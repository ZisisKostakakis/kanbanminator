"""
Rebase Service for PR management.

Provides functionality for rebasing PRs, detecting chains, squashing commits,
and cascade rebasing chained PRs.

IMPORTANT: All git operations are performed in FRESH CLONE workspaces to ensure:
1. User's local working directories are NEVER modified
2. No stale state from previous operations affects the current rebase
3. Each operation is isolated and predictable

The fresh clone is automatically cleaned up after each operation completes.
If conflicts are detected during rebase, the operation is aborted and the user
is instructed to resolve conflicts locally or use the AI-powered sync feature.
"""

import os
import logging
import asyncio
import shutil
from typing import Optional, List, TYPE_CHECKING
from dataclasses import dataclass, field
from pathlib import Path

from services.workspace_manager import (
    run_git_command,
    get_repo_path,
    clone_repository,
    sync_repository,
    WorkspaceError,
    BranchLockManager,
    BITBUCKET_WORKSPACE,
    WORKSPACES_ROOT,
)
from services.bitbucket_sync import BitbucketSyncService

if TYPE_CHECKING:
    from sqlalchemy.orm import Session
    from models import User

logger = logging.getLogger(__name__)


async def validate_repo_is_correct(repo_path: Path, repo_slug: str) -> bool:
    """
    Validate that the repository at repo_path is actually the correct Bitbucket repo.

    This prevents accidentally operating on a user's local workspace or wrong clone.

    Returns:
        True if the repo is valid and matches the expected Bitbucket repo
    """
    if not repo_path.exists():
        return False

    git_dir = repo_path / ".git"
    if not git_dir.exists():
        logger.warning(f"Path {repo_path} exists but is not a git repository")
        return False

    # Check origin URL to ensure it's the correct Bitbucket repo
    try:
        stdout, stderr, returncode = await run_git_command(
            ["git", "remote", "get-url", "origin"], repo_path
        )

        if returncode != 0:
            logger.warning(f"Failed to get origin URL for {repo_path}: {stderr}")
            return False

        origin_url = stdout.strip()

        # Validate the origin URL contains the expected workspace and repo
        expected_patterns = [
            f"{BITBUCKET_WORKSPACE}/{repo_slug}",  # HTTPS pattern
            f"{BITBUCKET_WORKSPACE}/{repo_slug}.git",  # HTTPS with .git
            f":{BITBUCKET_WORKSPACE}/{repo_slug}",  # SSH pattern
            f":{BITBUCKET_WORKSPACE}/{repo_slug}.git",  # SSH with .git
        ]

        is_valid = any(pattern in origin_url for pattern in expected_patterns)

        if not is_valid:
            logger.error(
                f"SECURITY: Repository at {repo_path} has wrong origin URL!\n"
                f"  Expected patterns: {expected_patterns}\n"
                f"  Actual origin: {origin_url}\n"
                f"  This could indicate an attempt to operate on the wrong repo."
            )
            return False

        return True

    except Exception as e:
        logger.error(f"Error validating repo at {repo_path}: {e}")
        return False


async def ensure_clean_repo_clone(
    db: "Session", user: "User", repo_slug: str, force_reclone: bool = False
) -> Path:
    """
    Ensure we have a clean, valid clone of the repository for operations.

    This function:
    1. Validates the workspace root is not a user's project directory
    2. Checks if existing clone is valid and points to correct origin
    3. Force reclones if needed to ensure a clean state

    Args:
        db: Database session
        user: User instance
        repo_slug: Repository slug
        force_reclone: If True, always delete and reclone

    Returns:
        Path to the valid repository clone

    Raises:
        WorkspaceError: If clone validation or creation fails
    """
    user_id = str(user.id)
    repo_path = get_repo_path(user_id, repo_slug)

    # CRITICAL: Ensure repo_path is under WORKSPACES_ROOT and not a user project
    try:
        repo_resolved = repo_path.resolve()
        workspaces_resolved = WORKSPACES_ROOT.resolve()

        # Check that repo_path is actually under WORKSPACES_ROOT
        if not str(repo_resolved).startswith(str(workspaces_resolved)):
            raise WorkspaceError(
                f"SECURITY ERROR: Repository path {repo_resolved} is not under "
                f"WORKSPACES_ROOT {workspaces_resolved}. Refusing to operate to "
                f"prevent damage to user's local repositories."
            )
    except Exception as e:
        if isinstance(e, WorkspaceError):
            raise
        logger.warning(f"Path resolution check failed: {e}")

    # Check if we need to reclone
    needs_clone = force_reclone or not repo_path.exists()

    if not needs_clone:
        # Validate existing repo is correct
        is_valid = await validate_repo_is_correct(repo_path, repo_slug)
        if not is_valid:
            logger.warning(
                f"Repository at {repo_path} is invalid or wrong, will reclone"
            )
            needs_clone = True

    if needs_clone:
        # Remove any existing directory
        if repo_path.exists():
            logger.info(f"Removing invalid/stale repo at {repo_path}")
            shutil.rmtree(repo_path)

        # Clone fresh
        logger.info(f"Cloning fresh copy of {repo_slug} for user {user_id}")
        await clone_repository(db, user, repo_slug, force=True)

        # Validate the new clone
        if not await validate_repo_is_correct(repo_path, repo_slug):
            raise WorkspaceError(
                f"Failed to create valid clone of {repo_slug}. "
                f"Please check Bitbucket credentials and try again."
            )

    return repo_path


@dataclass
class RebaseStatus:
    """Status of a PR's rebase state."""

    needs_rebase: bool = False
    behind_count: int = 0
    has_conflicts: bool = False
    conflict_files: list[str] = field(default_factory=list)
    in_progress: bool = False


@dataclass
class ChainInfo:
    """Information about a PR's position in a chain."""

    is_root: bool = True
    parent_pr_id: Optional[int] = None
    child_pr_ids: list[int] = field(default_factory=list)
    chain_depth: int = 0
    chain_id: Optional[str] = None


@dataclass
class Commit:
    """Represents a git commit."""

    hash: str
    message: str
    author: str
    date: str


@dataclass
class PullRequest:
    """Full PR representation with rebase status."""

    id: int
    repo_slug: str
    title: str
    source_branch: str
    destination_branch: str
    author: str
    state: str
    has_conflicts: bool
    chain_info: ChainInfo
    rebase_status: RebaseStatus
    commits: list[Commit]
    created_on: str
    updated_on: str


@dataclass
class ConflictFile:
    """A file with merge conflicts."""

    path: str
    ours: str
    theirs: str
    base: str
    resolved: Optional[str] = None


@dataclass
class ConflictState:
    """State of an in-progress rebase with conflicts."""

    pr_id: int
    repo_slug: str
    in_progress: bool
    files: list[ConflictFile]
    current_step: int = 0
    total_steps: int = 0


@dataclass
class RebaseResult:
    """Result of a rebase operation."""

    success: bool
    message: str
    new_commit_hash: Optional[str] = None
    conflicts: Optional[ConflictState] = None
    error: Optional[str] = None


class RebaseService:
    """
    Service for managing PR rebases and chain operations.
    """

    def __init__(self, db: "Session", user: "User"):
        self.db = db
        self.user = user
        self.user_id = str(user.id)
        self.bitbucket = BitbucketSyncService(user=user, db=db)

    async def get_all_prs(self) -> list[dict]:
        """
        Fetch all open PRs for the user with chain analysis and rebase status.
        """
        # Get PRs from Bitbucket
        all_prs_data = await self.bitbucket.get_all_open_prs_with_branches()

        # Filter to user's PRs only
        user_prs = [p for p in all_prs_data if p.get("is_authored_by_user", False)]

        # Build chain info
        chains = self.bitbucket.detect_pr_chains(all_prs_data)

        # Enhance PRs with rebase status
        result = []
        for pr_data in user_prs:
            pr_key = f"{pr_data['repo_slug']}_{pr_data['pr_id']}"
            chain_data = chains.get(pr_key, {})

            # Check rebase status
            rebase_status = await self._check_rebase_status(
                pr_data["repo_slug"],
                pr_data["source_branch"],
                pr_data["destination_branch"],
            )

            # Parse chain info
            chain_info = {
                "is_root": not chain_data.get("depends_on", []),
                "parent_pr_id": self._extract_pr_id(chain_data.get("depends_on", [])),
                "child_pr_ids": [
                    self._extract_pr_id([dep])
                    for dep in chain_data.get("depended_by", [])
                ],
                "chain_depth": chain_data.get("chain_position", 1) - 1,
                "chain_id": self._generate_chain_id(pr_data, chains)
                if chain_data.get("is_chained")
                else None,
            }

            result.append(
                {
                    "id": pr_data["pr_id"],
                    "repo_slug": pr_data["repo_slug"],
                    "workspace": BITBUCKET_WORKSPACE,  # Include workspace for Bitbucket URLs
                    "title": pr_data.get("title", ""),
                    "source_branch": pr_data["source_branch"],
                    "destination_branch": pr_data["destination_branch"],
                    "author": pr_data.get("author", ""),
                    "state": "OPEN",
                    "has_conflicts": pr_data.get("has_conflicts", False),
                    "chain_info": chain_info,
                    "rebase_status": {
                        "needs_rebase": rebase_status.needs_rebase,
                        "behind_count": rebase_status.behind_count,
                        "has_conflicts": rebase_status.has_conflicts,
                        "conflict_files": rebase_status.conflict_files,
                        "in_progress": rebase_status.in_progress,
                    },
                    "commits": [],  # Will be fetched separately if needed
                    "created_on": "",
                    "updated_on": "",
                }
            )

        return result

    def _extract_pr_id(self, deps: list[str]) -> Optional[int]:
        """Extract PR ID from dependency string like 'repo_123'."""
        if not deps:
            return None
        try:
            return int(deps[0].split("_")[-1])
        except (IndexError, ValueError):
            return None

    def _generate_chain_id(self, pr_data: dict, chains: dict) -> str:
        """Generate a unique chain ID by finding the root of the chain."""
        pr_key = f"{pr_data['repo_slug']}_{pr_data['pr_id']}"
        chain_data = chains.get(pr_key, {})

        # Walk up to find root
        current_key = pr_key
        visited = set()
        while current_key in chains and current_key not in visited:
            visited.add(current_key)
            depends_on = chains[current_key].get("depends_on", [])
            if depends_on:
                current_key = depends_on[0]
            else:
                break

        return f"chain_{current_key}"

    async def _check_rebase_status(
        self, repo_slug: str, source_branch: str, destination_branch: str
    ) -> RebaseStatus:
        """
        Check if a branch needs to be rebased onto its destination.

        Uses Bitbucket API to get the behind count directly, which is more
        reliable than local git operations and doesn't require a cloned repo.
        """
        try:
            # Get behind count from Bitbucket API (primary method)
            behind_count = await self.bitbucket.get_branch_behind_count(
                repo_slug, source_branch, destination_branch, for_author=True
            )

            # Check if rebase is in progress (only if repo is cloned locally)
            in_progress = False
            try:
                repo_path = get_repo_path(self.user_id, repo_slug)
                if repo_path.exists():
                    rebase_merge = repo_path / ".git" / "rebase-merge"
                    rebase_apply = repo_path / ".git" / "rebase-apply"
                    in_progress = rebase_merge.exists() or rebase_apply.exists()
            except Exception:
                # If we can't check local repo, just proceed without in_progress check
                pass

            if behind_count >= 0:
                return RebaseStatus(
                    needs_rebase=behind_count > 0,
                    behind_count=behind_count,
                    has_conflicts=False,
                    conflict_files=[],
                    in_progress=in_progress,
                )

            # Fallback to local git if Bitbucket API failed
            logger.debug(
                f"Bitbucket API behind count failed for {repo_slug}, trying local git"
            )
            return await self._check_rebase_status_local(
                repo_slug, source_branch, destination_branch
            )

        except Exception as e:
            logger.warning(
                f"Failed to check rebase status for {repo_slug}/{source_branch}: {e}"
            )
            # Return needs_rebase=True on error to avoid false "up to date" status
            return RebaseStatus(needs_rebase=True, behind_count=-1)

    async def _check_rebase_status_local(
        self, repo_slug: str, source_branch: str, destination_branch: str
    ) -> RebaseStatus:
        """
        Fallback method: Check rebase status using local git operations.
        Used when Bitbucket API is unavailable.

        Uses an isolated workspace clone, never operates on user's local repos.
        """
        try:
            # CRITICAL: Ensure we have a valid clone in the isolated workspace
            repo_path = await ensure_clean_repo_clone(self.db, self.user, repo_slug)

            # Fetch latest - this updates origin/* refs
            stdout, stderr, returncode = await run_git_command(
                ["git", "fetch", "origin", "--prune"], repo_path
            )
            if returncode != 0:
                logger.warning(f"Fetch failed for {repo_slug}: {stderr}")

            # Check if rebase is in progress
            rebase_merge = repo_path / ".git" / "rebase-merge"
            rebase_apply = repo_path / ".git" / "rebase-apply"
            in_progress = rebase_merge.exists() or rebase_apply.exists()

            # Verify both branches exist on origin
            stdout, stderr, returncode = await run_git_command(
                ["git", "rev-parse", "--verify", f"origin/{source_branch}"], repo_path
            )
            if returncode != 0:
                logger.warning(
                    f"Source branch origin/{source_branch} not found in {repo_slug}"
                )
                return RebaseStatus(
                    needs_rebase=True, behind_count=-1, in_progress=in_progress
                )

            stdout, stderr, returncode = await run_git_command(
                ["git", "rev-parse", "--verify", f"origin/{destination_branch}"],
                repo_path,
            )
            if returncode != 0:
                logger.warning(
                    f"Destination branch origin/{destination_branch} not found in {repo_slug}"
                )
                return RebaseStatus(
                    needs_rebase=True, behind_count=-1, in_progress=in_progress
                )

            # Find the merge base (common ancestor)
            stdout, stderr, returncode = await run_git_command(
                [
                    "git",
                    "merge-base",
                    f"origin/{source_branch}",
                    f"origin/{destination_branch}",
                ],
                repo_path,
            )
            if returncode != 0:
                logger.warning(
                    f"Could not find merge-base for {source_branch}..{destination_branch} in {repo_slug}: {stderr}"
                )
                return RebaseStatus(
                    needs_rebase=True, behind_count=-1, in_progress=in_progress
                )

            merge_base = stdout.strip()

            # Count commits on destination since the merge-base
            stdout, stderr, returncode = await run_git_command(
                [
                    "git",
                    "rev-list",
                    "--count",
                    f"{merge_base}..origin/{destination_branch}",
                ],
                repo_path,
            )

            behind_count = 0
            if returncode == 0 and stdout.strip().isdigit():
                behind_count = int(stdout.strip())
            else:
                logger.warning(
                    f"rev-list failed for {repo_slug}: returncode={returncode}, stderr={stderr}"
                )
                return RebaseStatus(
                    needs_rebase=True, behind_count=-1, in_progress=in_progress
                )

            return RebaseStatus(
                needs_rebase=behind_count > 0,
                behind_count=behind_count,
                has_conflicts=False,
                conflict_files=[],
                in_progress=in_progress,
            )
        except Exception as e:
            logger.warning(
                f"Failed to check rebase status locally for {repo_slug}/{source_branch}: {e}"
            )
            return RebaseStatus(needs_rebase=True, behind_count=-1)

    async def get_pr_commits(self, repo_slug: str, pr_id: int) -> list[dict]:
        """
        Get commits for a PR from the source branch.

        Uses an isolated workspace clone, never operates on user's local repos.
        """
        try:
            # Get PR details to find source branch
            pr_details = await self.bitbucket.get_pr_details(repo_slug, pr_id)
            if not pr_details:
                logger.warning(f"No PR details found for {repo_slug} PR #{pr_id}")
                return []

            source_branch = pr_details.get("source_branch")
            destination_branch = pr_details.get("destination_branch")

            if not source_branch or not destination_branch:
                logger.warning(
                    f"Missing branch info for {repo_slug} PR #{pr_id}: source={source_branch}, dest={destination_branch}"
                )
                return []

            # CRITICAL: Ensure we have a valid clone in the isolated workspace
            repo_path = await ensure_clean_repo_clone(self.db, self.user, repo_slug)

            # Fetch both the source and destination branches explicitly
            # A simple 'git fetch origin' only fetches the default branch
            await run_git_command(
                ["git", "fetch", "origin", destination_branch], repo_path
            )
            stdout, stderr, returncode = await run_git_command(
                [
                    "git",
                    "fetch",
                    "origin",
                    f"{source_branch}:refs/remotes/origin/{source_branch}",
                ],
                repo_path,
            )
            if returncode != 0:
                logger.warning(
                    f"Failed to fetch source branch {source_branch} for {repo_slug}: {stderr}"
                )
                # Try a full fetch as fallback
                await run_git_command(["git", "fetch", "origin", "--prune"], repo_path)

            # Get commits on source branch not in destination
            stdout, stderr, returncode = await run_git_command(
                [
                    "git",
                    "log",
                    f"origin/{destination_branch}..origin/{source_branch}",
                    "--format=%H|%s|%an|%aI",
                    "--no-merges",
                ],
                repo_path,
            )

            if returncode != 0:
                logger.warning(f"git log failed for {repo_slug} PR #{pr_id}: {stderr}")
                return []

            commits = []
            for line in stdout.strip().split("\n"):
                if not line:
                    continue
                parts = line.split("|", 3)
                if len(parts) >= 4:
                    commits.append(
                        {
                            "hash": parts[0][:8],
                            "message": parts[1],
                            "author": parts[2],
                            "date": parts[3],
                        }
                    )

            logger.debug(f"Found {len(commits)} commits for {repo_slug} PR #{pr_id}")
            return commits
        except Exception as e:
            logger.error(f"Failed to get commits for {repo_slug} PR #{pr_id}: {e}")
            return []

    async def rebase_pr(self, repo_slug: str, pr_id: int) -> RebaseResult:
        """
        Rebase a PR's source branch onto its destination branch.
        """
        try:
            # Get PR details
            pr_details = await self.bitbucket.get_pr_details(repo_slug, pr_id)
            if not pr_details:
                return RebaseResult(
                    success=False, message="PR not found", error="PR not found"
                )

            source_branch = pr_details.get("source_branch")
            destination_branch = pr_details.get("destination_branch")

            if not source_branch or not destination_branch:
                return RebaseResult(
                    success=False,
                    message="Branch info not found",
                    error="Branch info not found",
                )

            return await self._do_rebase(repo_slug, source_branch, destination_branch)
        except Exception as e:
            logger.error(f"Rebase failed for {repo_slug} PR #{pr_id}: {e}")
            return RebaseResult(success=False, message=str(e), error=str(e))

    async def _do_rebase(
        self,
        repo_slug: str,
        source_branch: str,
        destination_branch: str,
        squash: bool = False,
        squash_message: Optional[str] = None,
        squash_commit_hashes: Optional[List[str]] = None,
    ) -> RebaseResult:
        """
        Execute the actual rebase operation.

        IMPORTANT: This ALWAYS creates a fresh clone for the operation to avoid
        modifying any existing workspace or the user's local repositories.
        The fresh clone is cleaned up after the operation completes.
        """
        from services.workspace_manager import (
            create_task_workspace,
            cleanup_task_workspace,
            get_task_workspace_path,
        )
        import uuid

        # Generate a unique task ID for this rebase operation
        task_id = f"rebase_{repo_slug}_{source_branch}_{uuid.uuid4().hex[:8]}"
        repo_path = None

        # Acquire branch lock
        branch_lock = await BranchLockManager.get_lock(
            self.user_id, repo_slug, source_branch
        )

        async with branch_lock:
            try:
                # CRITICAL: Create a FRESH clone for this rebase operation
                # This ensures we never modify the user's local project or reuse stale state
                logger.info(
                    f"Creating fresh clone for rebase: {repo_slug}@{source_branch}"
                )
                repo_path = await create_task_workspace(
                    self.db, self.user, repo_slug, source_branch, task_id
                )

                # Fetch latest from origin (task workspace is already on the branch)
                await run_git_command(["git", "fetch", "origin"], repo_path)

                # Reset to origin to ensure we have the latest
                await run_git_command(
                    ["git", "reset", "--hard", f"origin/{source_branch}"], repo_path
                )

                if squash:
                    # Get all commit hashes in order (oldest first)
                    stdout, _, _ = await run_git_command(
                        [
                            "git",
                            "rev-list",
                            "--reverse",
                            f"origin/{destination_branch}..HEAD",
                        ],
                        repo_path,
                    )
                    all_commit_hashes = [
                        h.strip() for h in stdout.strip().split("\n") if h.strip()
                    ]
                    commit_count = len(all_commit_hashes)

                    if commit_count == 0:
                        # No commits to squash - branch is already up to date
                        await cleanup_task_workspace(
                            self.user_id, task_id, repo_slug
                        )
                        return RebaseResult(
                            success=False,
                            message="No commits to squash - branch is already up to date with destination",
                            error="No commits found",
                        )
                    elif commit_count == 1:
                        # Only one commit - nothing to squash
                        await cleanup_task_workspace(
                            self.user_id, task_id, repo_slug
                        )
                        return RebaseResult(
                            success=False,
                            message="Cannot squash - only 1 commit found. At least 2 commits are required to squash.",
                            error="Not enough commits to squash",
                        )
                    elif commit_count > 1:
                        # Check if we're squashing all commits or just selected ones
                        selected_hashes = (
                            set(squash_commit_hashes)
                            if squash_commit_hashes
                            else set(all_commit_hashes)
                        )
                        all_selected = (
                            len(selected_hashes) >= commit_count
                            or not squash_commit_hashes
                        )

                        if all_selected:
                            # Simple squash: soft reset to destination and create single commit
                            await run_git_command(
                                [
                                    "git",
                                    "reset",
                                    "--soft",
                                    f"origin/{destination_branch}",
                                ],
                                repo_path,
                            )

                            message = (
                                squash_message or f"Squashed {commit_count} commits"
                            )
                            stdout, stderr, returncode = await run_git_command(
                                ["git", "commit", "-m", message], repo_path
                            )

                            if returncode != 0:
                                await cleanup_task_workspace(
                                    self.user_id, task_id, repo_slug
                                )
                                return RebaseResult(
                                    success=False,
                                    message=f"Squash commit failed: {stderr}",
                                    error=stderr,
                                )
                        else:
                            # Selective squash: use interactive rebase with auto-generated todo
                            # Create a script that generates the rebase todo list
                            import os

                            logger.info(
                                f"Selective squash: {len(selected_hashes)} commits selected out of {len(all_commit_hashes)}"
                            )
                            logger.info(f"Selected hashes: {selected_hashes}")
                            logger.info(f"All commit hashes: {all_commit_hashes}")

                            # Build the rebase todo commands
                            # Selected commits: first one is "pick" (we'll amend message later), rest are "fixup"
                            # Unselected commits: "pick" (keep as-is)
                            todo_lines = []
                            first_selected = True
                            selected_count = 0

                            for commit_hash in all_commit_hashes:
                                short_hash = (
                                    commit_hash[:7]
                                    if len(commit_hash) > 7
                                    else commit_hash
                                )

                                # Check if this commit is in the selected list (match short or full hash)
                                is_selected = any(
                                    commit_hash.startswith(sel_hash)
                                    or sel_hash.startswith(short_hash)
                                    or short_hash == sel_hash[:7]
                                    if len(sel_hash) > 7
                                    else short_hash == sel_hash
                                    for sel_hash in selected_hashes
                                )

                                logger.info(
                                    f"Commit {short_hash}: selected={is_selected}"
                                )

                                if is_selected:
                                    selected_count += 1
                                    if first_selected:
                                        # First selected commit: pick it (we'll amend the message later)
                                        todo_lines.append(f"pick {short_hash}")
                                        first_selected = False
                                    else:
                                        # Subsequent selected commits: fixup into the first
                                        todo_lines.append(f"fixup {short_hash}")
                                else:
                                    # Unselected commit: keep it as-is
                                    todo_lines.append(f"pick {short_hash}")

                            logger.info(f"Selected count in todo: {selected_count}")

                            if selected_count < 2:
                                await cleanup_task_workspace(
                                    self.user_id, task_id, repo_slug
                                )
                                return RebaseResult(
                                    success=False,
                                    message="At least 2 commits must be selected to squash",
                                    error="Not enough commits selected",
                                )

                            # Create a temporary script for GIT_SEQUENCE_EDITOR
                            todo_content = "\n".join(todo_lines) + "\n"
                            script_path = os.path.join(
                                repo_path, ".git", "rebase-todo-script.sh"
                            )

                            logger.info(f"Rebase todo:\n{todo_content}")

                            with open(script_path, "w") as f:
                                f.write(f"""#!/bin/bash
cat > "$1" << 'REBASE_TODO'
{todo_content}REBASE_TODO
""")
                            os.chmod(script_path, 0o755)

                            # Run interactive rebase with our custom todo generator
                            env = os.environ.copy()
                            env["GIT_SEQUENCE_EDITOR"] = script_path

                            logger.info(
                                f"Running interactive rebase onto origin/{destination_branch}"
                            )
                            stdout, stderr, returncode = await run_git_command(
                                ["git", "rebase", "-i", f"origin/{destination_branch}"],
                                repo_path,
                                env=env,
                            )

                            logger.info(
                                f"Rebase result: returncode={returncode}, stdout={stdout}, stderr={stderr}"
                            )

                            if returncode != 0:
                                # Abort the rebase
                                await run_git_command(
                                    ["git", "rebase", "--abort"], repo_path
                                )
                                await cleanup_task_workspace(
                                    self.user_id, task_id, repo_slug
                                )
                                error_msg = (
                                    stderr
                                    or stdout
                                    or "Unknown error during interactive rebase"
                                )
                                logger.error(f"Interactive squash failed: {error_msg}")
                                return RebaseResult(
                                    success=False,
                                    message=f"Interactive squash failed: {error_msg}",
                                    error=error_msg,
                                )

                            # Now amend the squashed commit with the new message
                            if squash_message:
                                logger.info("Amending commit message")
                                stdout, stderr, returncode = await run_git_command(
                                    ["git", "commit", "--amend", "-m", squash_message],
                                    repo_path,
                                )

                                if returncode != 0:
                                    await cleanup_task_workspace(
                                        self.user_id, task_id, repo_slug
                                    )
                                    error_msg = (
                                        stderr or stdout or "Failed to amend commit"
                                    )
                                    logger.error(f"Amend failed: {error_msg}")
                                    return RebaseResult(
                                        success=False,
                                        message=f"Failed to update commit message: {error_msg}",
                                        error=error_msg,
                                    )

                            # Force push
                            logger.info(f"Force pushing to origin/{source_branch}")
                            stdout, stderr, returncode = await run_git_command(
                                [
                                    "git",
                                    "push",
                                    "--force-with-lease",
                                    "origin",
                                    source_branch,
                                ],
                                repo_path,
                            )

                            if returncode != 0:
                                await cleanup_task_workspace(
                                    self.user_id, task_id, repo_slug
                                )
                                error_msg = stderr or stdout or "Push failed"
                                logger.error(f"Push failed: {error_msg}")
                                return RebaseResult(
                                    success=False,
                                    message=f"Push failed: {error_msg}",
                                    error=error_msg,
                                )

                            # Get new commit hash
                            stdout, _, _ = await run_git_command(
                                ["git", "rev-parse", "--short", "HEAD"], repo_path
                            )
                            new_commit_hash = stdout.strip()

                            # Cleanup and return success
                            await cleanup_task_workspace(
                                self.user_id, task_id, repo_slug
                            )
                            return RebaseResult(
                                success=True,
                                message=f"Successfully squashed {len(selected_hashes)} commits onto {destination_branch}",
                                new_commit_hash=new_commit_hash,
                            )

                # Rebase onto destination
                stdout, stderr, returncode = await run_git_command(
                    ["git", "rebase", f"origin/{destination_branch}"], repo_path
                )

                if returncode != 0:
                    # Check for conflicts
                    if "conflict" in stderr.lower() or "conflict" in stdout.lower():
                        # Get conflict details before aborting
                        conflicts = await self._get_conflict_state(
                            repo_slug, source_branch, repo_path
                        )

                        # Get list of conflicted files for the error message
                        conflict_files_str = (
                            ", ".join([f.path for f in conflicts.files])
                            if conflicts.files
                            else "unknown files"
                        )

                        # Abort the rebase since we can't resolve conflicts in a fresh clone
                        # (The workspace is temporary and conflict resolution UI expects persistent state)
                        await run_git_command(["git", "rebase", "--abort"], repo_path)

                        # Cleanup the task workspace
                        await cleanup_task_workspace(self.user_id, task_id, repo_slug)

                        return RebaseResult(
                            success=False,
                            message=f"Rebase has conflicts in: {conflict_files_str}. Please resolve conflicts locally and push, or use the AI-powered 'Sync with Main' which can handle conflicts automatically.",
                            error=f"Conflicts detected in: {conflict_files_str}",
                            conflicts=None,  # Don't return conflicts since we aborted
                        )

                    # Abort and report error
                    await run_git_command(["git", "rebase", "--abort"], repo_path)
                    # Cleanup the task workspace
                    await cleanup_task_workspace(self.user_id, task_id, repo_slug)
                    return RebaseResult(
                        success=False, message=f"Rebase failed: {stderr}", error=stderr
                    )

                # Force push with lease
                stdout, stderr, returncode = await run_git_command(
                    ["git", "push", "--force-with-lease", "origin", source_branch],
                    repo_path,
                )

                if returncode != 0:
                    # Cleanup the task workspace
                    await cleanup_task_workspace(self.user_id, task_id, repo_slug)
                    return RebaseResult(
                        success=False, message=f"Push failed: {stderr}", error=stderr
                    )

                # Get new commit hash
                stdout, _, _ = await run_git_command(
                    ["git", "rev-parse", "--short", "HEAD"], repo_path
                )
                new_commit_hash = stdout.strip()

                # Cleanup the task workspace after successful rebase
                await cleanup_task_workspace(self.user_id, task_id, repo_slug)
                logger.info(f"Cleaned up rebase workspace for task {task_id}")

                return RebaseResult(
                    success=True,
                    message=f"Successfully rebased {source_branch} onto {destination_branch}",
                    new_commit_hash=new_commit_hash,
                )

            except Exception as e:
                logger.error(f"Rebase error: {e}")
                # Try to abort any in-progress rebase
                if repo_path:
                    try:
                        await run_git_command(["git", "rebase", "--abort"], repo_path)
                    except:
                        pass
                    # Cleanup the task workspace
                    try:
                        await cleanup_task_workspace(self.user_id, task_id, repo_slug)
                    except Exception as cleanup_error:
                        logger.warning(
                            f"Failed to cleanup rebase workspace: {cleanup_error}"
                        )
                return RebaseResult(success=False, message=str(e), error=str(e))

    async def _get_conflict_state(
        self, repo_slug: str, source_branch: str, repo_path: Path
    ) -> ConflictState:
        """
        Get the current conflict state during a rebase.
        """
        # Get list of conflicted files
        stdout, _, _ = await run_git_command(
            ["git", "diff", "--name-only", "--diff-filter=U"], repo_path
        )

        conflict_files = []
        for file_path in stdout.strip().split("\n"):
            if not file_path:
                continue

            # Read file content with conflict markers
            full_path = repo_path / file_path
            if full_path.exists():
                content = full_path.read_text()
                conflict_files.append(
                    ConflictFile(
                        path=file_path,
                        ours="",  # Would need to extract from git
                        theirs="",
                        base="",
                        resolved=None,
                    )
                )

        return ConflictState(
            pr_id=0,  # Will be set by caller
            repo_slug=repo_slug,
            in_progress=True,
            files=conflict_files,
            current_step=1,
            total_steps=1,
        )

    async def squash_rebase_pr(
        self,
        repo_slug: str,
        pr_id: int,
        squash_message: str,
        commit_hashes: Optional[List[str]] = None,
    ) -> RebaseResult:
        """
        Squash selected commits and rebase onto destination.
        If commit_hashes is provided, only those commits will be squashed.
        Otherwise, all commits will be squashed.
        """
        try:
            pr_details = await self.bitbucket.get_pr_details(repo_slug, pr_id)
            if not pr_details:
                return RebaseResult(
                    success=False, message="PR not found", error="PR not found"
                )

            source_branch = pr_details.get("source_branch")
            destination_branch = pr_details.get("destination_branch")

            if not source_branch or not destination_branch:
                return RebaseResult(
                    success=False,
                    message="Branch info not found",
                    error="Branch info not found",
                )

            return await self._do_rebase(
                repo_slug,
                source_branch,
                destination_branch,
                squash=True,
                squash_message=squash_message,
                squash_commit_hashes=commit_hashes,
            )
        except Exception as e:
            logger.error(f"Squash rebase failed for {repo_slug} PR #{pr_id}: {e}")
            return RebaseResult(success=False, message=str(e), error=str(e))

    async def sync_pr_with_main(self, repo_slug: str, pr_id: int) -> RebaseResult:
        """
        Sync a PR with the main/master branch.
        This rebases onto the PR's destination which should be main/master or another branch.
        """
        return await self.rebase_pr(repo_slug, pr_id)

    async def cascade_rebase_chain(
        self, repo_slug: str, root_pr_id: int
    ) -> RebaseResult:
        """
        Cascade rebase an entire PR chain starting from the root.
        Each PR in the chain is rebased onto its parent.
        """
        try:
            # Get all PRs to find the chain
            all_prs = await self.get_all_prs()

            # Find all PRs in this chain
            chain_prs = []
            for pr in all_prs:
                chain_info = pr.get("chain_info", {})
                if chain_info.get("chain_id") and str(root_pr_id) in chain_info.get(
                    "chain_id", ""
                ):
                    chain_prs.append(pr)

            if not chain_prs:
                # Maybe just a single PR
                return await self.rebase_pr(repo_slug, root_pr_id)

            # Sort by chain depth (root first)
            chain_prs.sort(key=lambda p: p.get("chain_info", {}).get("chain_depth", 0))

            # Rebase each PR in order
            results = []
            for pr in chain_prs:
                result = await self.rebase_pr(pr["repo_slug"], pr["id"])
                results.append(result)

                if not result.success:
                    return RebaseResult(
                        success=False,
                        message=f"Cascade rebase failed at PR #{pr['id']}: {result.message}",
                        conflicts=result.conflicts,
                        error=result.error,
                    )

            return RebaseResult(
                success=True,
                message=f"Successfully cascade rebased {len(chain_prs)} PRs",
            )

        except Exception as e:
            logger.error(f"Cascade rebase failed: {e}")
            return RebaseResult(success=False, message=str(e), error=str(e))

    async def get_conflict_state(
        self, repo_slug: str, pr_id: int
    ) -> Optional[ConflictState]:
        """
        Get the conflict state for a PR if a rebase is in progress.

        Uses the isolated workspace clone, never operates on user's local repos.
        """
        try:
            repo_path = get_repo_path(self.user_id, repo_slug)

            if not repo_path.exists():
                return None

            # Validate this is the correct repo before reading
            if not await validate_repo_is_correct(repo_path, repo_slug):
                logger.error(
                    f"Repository validation failed for {repo_slug} at {repo_path}"
                )
                return None

            # Check if rebase is in progress
            rebase_merge = repo_path / ".git" / "rebase-merge"
            rebase_apply = repo_path / ".git" / "rebase-apply"

            if not rebase_merge.exists() and not rebase_apply.exists():
                return ConflictState(
                    pr_id=pr_id, repo_slug=repo_slug, in_progress=False, files=[]
                )

            # Get conflicted files
            stdout, _, _ = await run_git_command(
                ["git", "diff", "--name-only", "--diff-filter=U"], repo_path
            )

            conflict_files = []
            for file_path in stdout.strip().split("\n"):
                if not file_path:
                    continue

                full_path = repo_path / file_path
                if full_path.exists():
                    # Get the three versions
                    ours, _, _ = await run_git_command(
                        ["git", "show", f":2:{file_path}"], repo_path
                    )
                    theirs, _, _ = await run_git_command(
                        ["git", "show", f":3:{file_path}"], repo_path
                    )
                    base, _, _ = await run_git_command(
                        ["git", "show", f":1:{file_path}"], repo_path
                    )

                    conflict_files.append(
                        ConflictFile(
                            path=file_path, ours=ours, theirs=theirs, base=base
                        )
                    )

            return ConflictState(
                pr_id=pr_id, repo_slug=repo_slug, in_progress=True, files=conflict_files
            )

        except Exception as e:
            logger.error(f"Failed to get conflict state: {e}")
            return None

    async def resolve_conflicts(
        self, repo_slug: str, pr_id: int, resolutions: list[dict]
    ) -> RebaseResult:
        """
        Apply conflict resolutions and continue the rebase.

        Uses the isolated workspace clone, never operates on user's local repos.
        """
        try:
            repo_path = get_repo_path(self.user_id, repo_slug)

            if not repo_path.exists():
                return RebaseResult(
                    success=False,
                    message="Repository not found",
                    error="Repository not found",
                )

            # Validate this is the correct repo before modifying
            if not await validate_repo_is_correct(repo_path, repo_slug):
                return RebaseResult(
                    success=False,
                    message="Invalid repository - refusing to operate on potentially wrong repo",
                    error="Repository validation failed",
                )

            # Apply each resolution
            for resolution in resolutions:
                file_path = resolution.get("path")
                content = resolution.get("content")

                if file_path and content is not None:
                    full_path = repo_path / file_path
                    full_path.write_text(content)

                    await run_git_command(["git", "add", file_path], repo_path)

            # Continue rebase
            stdout, stderr, returncode = await run_git_command(
                ["git", "rebase", "--continue"],
                repo_path,
                env={"GIT_EDITOR": "true"},  # Skip commit message editor
            )

            if returncode != 0:
                # Check if there are more conflicts
                conflict_state = await self.get_conflict_state(repo_slug, pr_id)
                if conflict_state and conflict_state.files:
                    return RebaseResult(
                        success=False,
                        message="More conflicts to resolve",
                        conflicts=conflict_state,
                    )

                return RebaseResult(
                    success=False, message=f"Continue failed: {stderr}", error=stderr
                )

            # Push the result
            # Get the source branch
            pr_details = await self.bitbucket.get_pr_details(repo_slug, pr_id)
            source_branch = pr_details.get("source_branch") if pr_details else None

            if source_branch:
                stdout, stderr, returncode = await run_git_command(
                    ["git", "push", "--force-with-lease", "origin", source_branch],
                    repo_path,
                )

                if returncode != 0:
                    return RebaseResult(
                        success=False, message=f"Push failed: {stderr}", error=stderr
                    )

            return RebaseResult(
                success=True, message="Conflicts resolved and rebase completed"
            )

        except Exception as e:
            logger.error(f"Failed to resolve conflicts: {e}")
            return RebaseResult(success=False, message=str(e), error=str(e))

    async def abort_rebase(self, repo_slug: str, pr_id: int) -> dict:
        """
        Abort an in-progress rebase.

        Uses the isolated workspace clone, never operates on user's local repos.
        """
        try:
            repo_path = get_repo_path(self.user_id, repo_slug)

            if not repo_path.exists():
                return {"success": False, "error": "Repository not found"}

            # Validate this is the correct repo before modifying
            if not await validate_repo_is_correct(repo_path, repo_slug):
                return {
                    "success": False,
                    "error": "Invalid repository - refusing to operate on potentially wrong repo",
                }

            await run_git_command(["git", "rebase", "--abort"], repo_path)

            return {"success": True}

        except Exception as e:
            logger.error(f"Failed to abort rebase: {e}")
            return {"success": False, "error": str(e)}
