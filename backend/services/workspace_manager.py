"""
Workspace Manager for per-user repository management.

Handles creation and management of isolated workspaces for each user,
including git operations for cloning and syncing repositories.
"""

import os
import logging
import asyncio
import shutil
from pathlib import Path
from typing import Optional, List
from datetime import datetime
from urllib.parse import quote

from sqlalchemy.orm import Session
from models import User
from services.bitbucket_auth import get_valid_access_token

logger = logging.getLogger(__name__)


# =============================================================================
# Branch-Level Lock Manager for Serializing Push Operations
# =============================================================================

class BranchLockManager:
    """
    Manages asyncio locks per (user_id, repo_slug, branch) to serialize
    push operations and prevent concurrent push conflicts.
    """
    
    _instance = None
    _locks: dict[str, asyncio.Lock] = {}
    _lock_mutex = asyncio.Lock()
    
    @classmethod
    async def get_lock(cls, user_id: str, repo_slug: str, branch: str) -> asyncio.Lock:
        """
        Get or create a lock for the given branch.
        
        Args:
            user_id: The user's ID
            repo_slug: The repository slug
            branch: The branch name
            
        Returns:
            asyncio.Lock for this branch
        """
        key = f"{user_id}:{repo_slug}:{branch}"
        
        # Use mutex to safely create locks
        async with cls._lock_mutex:
            if key not in cls._locks:
                cls._locks[key] = asyncio.Lock()
                logger.debug(f"Created branch lock for {key}")
            return cls._locks[key]
    
    @classmethod
    async def cleanup_lock(cls, user_id: str, repo_slug: str, branch: str) -> None:
        """
        Remove a lock when no longer needed (optional cleanup).
        Only removes if the lock is not currently held.
        """
        key = f"{user_id}:{repo_slug}:{branch}"
        async with cls._lock_mutex:
            if key in cls._locks and not cls._locks[key].locked():
                del cls._locks[key]
                logger.debug(f"Cleaned up branch lock for {key}")

# Workspace configuration
_workspaces_root_env = os.getenv("WORKSPACES_ROOT", "/data/workspaces")
WORKSPACES_ROOT = Path(os.path.expanduser(_workspaces_root_env))
BITBUCKET_WORKSPACE = os.getenv("BITBUCKET_WORKSPACE", "")

# SSH key for git operations (optional - for local development)
# If set, uses SSH instead of HTTPS for cloning
SSH_KEY_PATH = os.getenv("GIT_SSH_KEY_PATH", "")
if SSH_KEY_PATH:
    SSH_KEY_PATH = os.path.expanduser(SSH_KEY_PATH)

# Validate workspaces root on module load
def _validate_workspaces_root():
    """Validate and log workspace root configuration."""
    if not WORKSPACES_ROOT.exists():
        try:
            WORKSPACES_ROOT.mkdir(parents=True, exist_ok=True)
            logger.info(f"Created workspaces root directory: {WORKSPACES_ROOT}")
        except PermissionError:
            logger.error(
                f"Cannot create workspaces root at {WORKSPACES_ROOT}. "
                f"Please create it manually or set WORKSPACES_ROOT to a writable path."
            )
        except Exception as e:
            logger.error(f"Error creating workspaces root: {e}")
    else:
        logger.info(f"Using workspaces root: {WORKSPACES_ROOT}")

# Run validation at import time
_validate_workspaces_root()

# Default repositories to clone (set via BITBUCKET_REPOSITORIES env var)
DEFAULT_REPOSITORIES: list[str] = [
    slug.strip()
    for slug in os.getenv("BITBUCKET_REPOSITORIES", "").split(",")
    if slug.strip()
]


class WorkspaceError(Exception):
    """Raised when workspace operations fail."""
    pass


def get_user_workspace_path(user_id: str) -> Path:
    """
    Get the workspace path for a user.
    
    Args:
        user_id: The user's ID
        
    Returns:
        Path to the user's workspace directory
    """
    return WORKSPACES_ROOT / user_id


def get_user_repos_path(user_id: str) -> Path:
    """
    Get the path to a user's repositories directory.
    
    Args:
        user_id: The user's ID
        
    Returns:
        Path to the user's repos directory
    """
    return get_user_workspace_path(user_id) / "repos"


def get_repo_path(user_id: str, repo_slug: str) -> Path:
    """
    Get the path to a specific repository for a user.
    
    Args:
        user_id: The user's ID
        repo_slug: The repository slug
        
    Returns:
        Path to the repository
    """
    return get_user_repos_path(user_id) / repo_slug


async def ensure_workspace_exists(user_id: str) -> Path:
    """
    Ensure the user's workspace directory exists.
    
    Args:
        user_id: The user's ID
        
    Returns:
        Path to the workspace
    """
    workspace_path = get_user_workspace_path(user_id)
    repos_path = get_user_repos_path(user_id)
    
    # Create directories if they don't exist
    workspace_path.mkdir(parents=True, exist_ok=True)
    repos_path.mkdir(parents=True, exist_ok=True)
    
    # Create a user-specific gitconfig
    gitconfig_path = workspace_path / ".gitconfig"
    if not gitconfig_path.exists():
        gitconfig_path.write_text(
            "[core]\n"
            "\tautocrlf = input\n"
            "[credential]\n"
            "\thelper = store\n"
        )
    
    logger.info(f"Ensured workspace exists for user {user_id} at {workspace_path}")
    return workspace_path


def _get_ssh_env() -> dict:
    """
    Get environment variables for SSH-based git operations.
    
    Returns:
        Dict with GIT_SSH_COMMAND if SSH key is configured
    """
    if SSH_KEY_PATH and os.path.exists(SSH_KEY_PATH):
        # Use specific SSH key with strict host key checking disabled for automation
        return {
            "GIT_SSH_COMMAND": f"ssh -i {SSH_KEY_PATH} -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null"
        }
    return {}


def _get_ssh_clone_url(repo_slug: str) -> str:
    """
    Get SSH clone URL for a repository.
    
    Args:
        repo_slug: The repository slug
        
    Returns:
        SSH clone URL
    """
    return f"git@bitbucket.org:{BITBUCKET_WORKSPACE}/{repo_slug}.git"


def _use_ssh_for_clone() -> bool:
    """Check if SSH should be used for cloning (based on GIT_SSH_KEY_PATH env var)."""
    return bool(SSH_KEY_PATH and os.path.exists(SSH_KEY_PATH))


async def run_git_command(
    command: List[str],
    cwd: Path,
    env: Optional[dict] = None,
    timeout: int = 300,
) -> tuple[str, str, int]:
    """
    Run a git command asynchronously.
    
    Args:
        command: The git command to run (e.g., ["git", "clone", ...])
        cwd: Working directory for the command
        env: Optional environment variables
        timeout: Command timeout in seconds
        
    Returns:
        Tuple of (stdout, stderr, return_code)
    """
    full_env = os.environ.copy()
    
    # Add SSH key environment if configured
    full_env.update(_get_ssh_env())
    
    if env:
        full_env.update(env)
    
    process = await asyncio.create_subprocess_exec(
        *command,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        cwd=str(cwd),
        env=full_env,
    )
    
    try:
        stdout, stderr = await asyncio.wait_for(
            process.communicate(),
            timeout=timeout,
        )
        return stdout.decode(), stderr.decode(), process.returncode or 0
    except asyncio.TimeoutError:
        process.kill()
        raise WorkspaceError(f"Git command timed out after {timeout}s: {' '.join(command)}")


def _get_clone_credentials() -> tuple[str, str] | None:
    """
    Get clone credentials from environment (fallback for local development).
    
    Returns:
        Tuple of (username, password/token) URL-encoded for use in git URLs,
        or None if not configured
    """
    username = os.getenv("BITBUCKET_USERNAME", "")
    password = os.getenv("BITBUCKET_APP_PASSWORD", "")
    if username and password:
        # URL-encode credentials to handle special characters
        return quote(username, safe=""), quote(password, safe="")
    return None


async def clone_repository(
    db: Session,
    user: User,
    repo_slug: str,
    force: bool = False,
) -> Path:
    """
    Clone a repository to the user's workspace using their Bitbucket OAuth token.
    Falls back to legacy app password credentials for local development.

    Args:
        db: Database session
        user: User model instance
        repo_slug: The repository slug to clone
        force: If True, delete and re-clone if exists

    Returns:
        Path to the cloned repository

    Raises:
        WorkspaceError: If cloning fails
    """
    from settings import is_demo_mode

    # Demo mode: skip cloning, return fake path
    if is_demo_mode():
        user_id = str(user.id)
        await ensure_workspace_exists(user_id)
        repo_path = get_repo_path(user_id, repo_slug)
        repo_path.mkdir(parents=True, exist_ok=True)
        return repo_path

    user_id = str(user.id)
    
    # Ensure workspace exists
    await ensure_workspace_exists(user_id)
    
    # Get the repo path
    repo_path = get_repo_path(user_id, repo_slug)
    
    # Check if already cloned
    if repo_path.exists():
        if force:
            logger.info(f"Force re-cloning {repo_slug} for user {user_id}")
            shutil.rmtree(repo_path)
        else:
            logger.info(f"Repository {repo_slug} already exists for user {user_id}")
            return repo_path
    
    # Determine clone URL based on available credentials
    # Priority: 1. SSH key, 2. OAuth token, 3. Legacy HTTPS credentials
    
    if _use_ssh_for_clone():
        # Use SSH with configured key
        clone_url = _get_ssh_clone_url(repo_slug)
        logger.info(f"Using SSH key for cloning {repo_slug}")
    else:
        # Try OAuth token
        access_token = await get_valid_access_token(db, user)
        
        if access_token:
            clone_url = f"https://x-token-auth:{access_token}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
            logger.info(f"Using OAuth token for cloning {repo_slug}")
        else:
            # Fallback to legacy credentials (for local development)
            legacy_creds = _get_clone_credentials()
            if legacy_creds:
                username, password = legacy_creds
                clone_url = f"https://{username}:{password}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
                logger.info(f"Using legacy credentials for cloning {repo_slug}")
            else:
                raise WorkspaceError(
                    "Bitbucket authentication not configured. Please either:\n"
                    "1. Set GIT_SSH_KEY_PATH in .env for SSH authentication, or\n"
                    "2. Connect your Bitbucket account in Settings (OAuth), or\n"
                    "3. Set BITBUCKET_USERNAME and BITBUCKET_APP_PASSWORD in .env"
                )
    
    # Clone the repository
    repos_path = get_user_repos_path(user_id)
    command = ["git", "clone", "--depth", "50", clone_url, repo_slug]
    
    logger.info(f"Cloning {repo_slug} for user {user_id}...")
    stdout, stderr, returncode = await run_git_command(command, repos_path)
    
    if returncode != 0:
        raise WorkspaceError(f"Failed to clone {repo_slug}: {stderr}")
    
    logger.info(f"Successfully cloned {repo_slug} for user {user_id}")
    
    # Initialize git submodules
    logger.info(f"Initializing git submodules for {repo_slug}...")
    stdout, stderr, returncode = await run_git_command(
        ["git", "submodule", "update", "--init", "--recursive"],
        repo_path,
        timeout=300  # Submodule init can take a while
    )
    if returncode != 0:
        logger.warning(f"Failed to initialize submodules for {repo_slug}: {stderr}")
    else:
        logger.info(f"Submodules initialized for {repo_slug}")
    
    # Configure the repo with user info
    await configure_repo_for_user(user, repo_path)
    
    return repo_path


async def configure_repo_for_user(user: User, repo_path: Path) -> None:
    """
    Configure git user settings for a repository.
    
    Args:
        user: User model instance
        repo_path: Path to the repository
    """
    # Set git user name and email
    await run_git_command(
        ["git", "config", "user.email", user.email],
        repo_path
    )
    await run_git_command(
        ["git", "config", "user.name", user.name],
        repo_path
    )


async def sync_repository(
    db: Session,
    user: User,
    repo_slug: str,
    branch: str,
) -> Path:
    """
    Ensure a repository is cloned and checked out to the specified branch.
    
    Args:
        db: Database session
        user: User model instance
        repo_slug: The repository slug
        branch: The branch to checkout
        
    Returns:
        Path to the repository
        
    Raises:
        WorkspaceError: If sync fails
    """
    user_id = str(user.id)
    repo_path = get_repo_path(user_id, repo_slug)
    
    # Clone if doesn't exist
    if not repo_path.exists():
        await clone_repository(db, user, repo_slug)
    
    # Determine remote URL based on available credentials
    # Priority: 1. SSH key, 2. OAuth token, 3. Legacy HTTPS credentials
    
    if _use_ssh_for_clone():
        remote_url = _get_ssh_clone_url(repo_slug)
    else:
        access_token = await get_valid_access_token(db, user)
        
        if access_token:
            remote_url = f"https://x-token-auth:{access_token}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
        else:
            legacy_creds = _get_clone_credentials()
            if legacy_creds:
                username, password = legacy_creds
                remote_url = f"https://{username}:{password}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
            else:
                raise WorkspaceError("Bitbucket account not connected")
    
    # Update the remote URL
    await run_git_command(
        ["git", "remote", "set-url", "origin", remote_url],
        repo_path
    )
    
    # Fetch latest changes
    logger.info(f"Fetching {repo_slug} for user {user_id}...")
    stdout, stderr, returncode = await run_git_command(
        ["git", "fetch", "origin"],
        repo_path
    )
    
    if returncode != 0:
        raise WorkspaceError(f"Failed to fetch {repo_slug}: {stderr}")
    
    # Stash any local changes
    await run_git_command(
        ["git", "stash", "--include-untracked"],
        repo_path
    )
    
    # Checkout the branch
    logger.info(f"Checking out branch {branch} in {repo_slug}...")
    
    # Try to checkout the branch (may be local or remote)
    stdout, stderr, returncode = await run_git_command(
        ["git", "checkout", branch],
        repo_path
    )
    
    if returncode != 0:
        # Try checking out from origin
        stdout, stderr, returncode = await run_git_command(
            ["git", "checkout", "-b", branch, f"origin/{branch}"],
            repo_path
        )
        
        if returncode != 0:
            raise WorkspaceError(f"Failed to checkout branch {branch}: {stderr}")
    
    # Pull latest changes for this branch
    stdout, stderr, returncode = await run_git_command(
        ["git", "pull", "--ff-only", "origin", branch],
        repo_path
    )
    
    if returncode != 0:
        # If fast-forward fails, try resetting to origin
        logger.warning(f"Fast-forward pull failed, resetting to origin/{branch}")
        await run_git_command(
            ["git", "reset", "--hard", f"origin/{branch}"],
            repo_path
        )
    
    # Update submodules after sync
    logger.info(f"Updating git submodules for {repo_slug}...")
    stdout, stderr, returncode = await run_git_command(
        ["git", "submodule", "update", "--init", "--recursive"],
        repo_path,
        timeout=300
    )
    if returncode != 0:
        logger.warning(f"Failed to update submodules for {repo_slug}: {stderr}")
    
    logger.info(f"Synced {repo_slug} to branch {branch} for user {user_id}")
    return repo_path


async def commit_changes(
    db: Session,
    user: User,
    repo_slug: str,
    commit_message: str,
) -> str:
    """
    Stage and commit changes in a repository.
    
    Args:
        db: Database session
        user: User model instance
        repo_slug: The repository slug
        commit_message: The commit message
        
    Returns:
        The commit hash
    """
    user_id = str(user.id)
    repo_path = get_repo_path(user_id, repo_slug)
    
    if not repo_path.exists():
        raise WorkspaceError(f"Repository {repo_slug} not found")
    
    # Stage all changes
    await run_git_command(["git", "add", "-A"], repo_path)
    
    # Check if there are changes to commit
    stdout, stderr, returncode = await run_git_command(
        ["git", "status", "--porcelain"],
        repo_path
    )
    
    if not stdout.strip():
        raise WorkspaceError("No changes to commit")
    
    # Commit
    stdout, stderr, returncode = await run_git_command(
        ["git", "commit", "-m", commit_message],
        repo_path
    )
    
    if returncode != 0:
        raise WorkspaceError(f"Failed to commit: {stderr}")
    
    # Get commit hash
    stdout, stderr, returncode = await run_git_command(
        ["git", "rev-parse", "--short", "HEAD"],
        repo_path
    )
    
    commit_hash = stdout.strip()
    logger.info(f"Created commit {commit_hash} in {repo_slug} for user {user_id}")
    return commit_hash


async def push_changes(
    db: Session,
    user: User,
    repo_slug: str,
    branch: str,
) -> None:
    """
    Push changes to the remote repository.

    Args:
        db: Database session
        user: User model instance
        repo_slug: The repository slug
        branch: The branch to push
    """
    from settings import is_demo_mode

    # Demo mode: skip push
    if is_demo_mode():
        logger.info(f"Demo mode: skipping push for {repo_slug}/{branch}")
        return

    user_id = str(user.id)
    repo_path = get_repo_path(user_id, repo_slug)
    
    if not repo_path.exists():
        raise WorkspaceError(f"Repository {repo_slug} not found")
    
    # Determine remote URL based on available credentials
    # Priority: 1. SSH key, 2. OAuth token, 3. Legacy HTTPS credentials
    
    if _use_ssh_for_clone():
        remote_url = _get_ssh_clone_url(repo_slug)
    else:
        access_token = await get_valid_access_token(db, user)
        
        if access_token:
            remote_url = f"https://x-token-auth:{access_token}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
        else:
            legacy_creds = _get_clone_credentials()
            if legacy_creds:
                username, password = legacy_creds
                remote_url = f"https://{username}:{password}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
            else:
                raise WorkspaceError("Bitbucket account not connected")
    
    # Update remote URL
    await run_git_command(
        ["git", "remote", "set-url", "origin", remote_url],
        repo_path
    )
    
    # Push
    logger.info(f"Pushing {branch} in {repo_slug} for user {user_id}...")
    stdout, stderr, returncode = await run_git_command(
        ["git", "push", "origin", branch],
        repo_path
    )
    
    if returncode != 0:
        raise WorkspaceError(f"Failed to push: {stderr}")
    
    logger.info(f"Successfully pushed {branch} in {repo_slug}")


async def get_staged_diff(user_id: str, repo_slug: str) -> str:
    """
    Get the diff of staged changes in a repository.
    
    Args:
        user_id: The user's ID
        repo_slug: The repository slug
        
    Returns:
        The diff output
    """
    repo_path = get_repo_path(user_id, repo_slug)
    
    if not repo_path.exists():
        raise WorkspaceError(f"Repository {repo_slug} not found")
    
    stdout, stderr, returncode = await run_git_command(
        ["git", "diff", "--cached"],
        repo_path
    )
    
    return stdout


async def get_unstaged_diff(user_id: str, repo_slug: str) -> str:
    """
    Get the diff of unstaged changes in a repository.
    
    Args:
        user_id: The user's ID
        repo_slug: The repository slug
        
    Returns:
        The diff output
    """
    repo_path = get_repo_path(user_id, repo_slug)
    
    if not repo_path.exists():
        raise WorkspaceError(f"Repository {repo_slug} not found")
    
    stdout, stderr, returncode = await run_git_command(
        ["git", "diff"],
        repo_path
    )
    
    return stdout


async def cleanup_workspace(user_id: str) -> None:
    """
    Delete a user's entire workspace.
    
    Args:
        user_id: The user's ID
    """
    workspace_path = get_user_workspace_path(user_id)
    
    if workspace_path.exists():
        shutil.rmtree(workspace_path)
        logger.info(f"Deleted workspace for user {user_id}")


async def get_workspace_status(user_id: str) -> dict:
    """
    Get the status of a user's workspace.
    
    Args:
        user_id: The user's ID
        
    Returns:
        Dict with workspace status info
    """
    workspace_path = get_user_workspace_path(user_id)
    repos_path = get_user_repos_path(user_id)
    
    if not workspace_path.exists():
        return {
            "exists": False,
            "repos": [],
        }
    
    # List cloned repos
    repos = []
    if repos_path.exists():
        for entry in repos_path.iterdir():
            if entry.is_dir() and (entry / ".git").exists():
                repos.append(entry.name)
    
    return {
        "exists": True,
        "path": str(workspace_path),
        "repos": repos,
    }


# =============================================================================
# Task-Specific Workspace Functions (Clean Clones)
# =============================================================================

def get_task_workspaces_path(user_id: str) -> Path:
    """
    Get the path to a user's task workspaces directory.
    
    Task workspaces are isolated clean clones created per-task to avoid
    uncommitted changes and conflicts.
    
    Args:
        user_id: The user's ID
        
    Returns:
        Path to the user's task workspaces directory
    """
    return get_user_workspace_path(user_id) / "task_workspaces"


def get_task_workspace_path(user_id: str, task_id: str, repo_slug: str) -> Path:
    """
    Get the path to a specific task workspace.
    
    Args:
        user_id: The user's ID
        task_id: The task ID (unique identifier for the task)
        repo_slug: The repository slug
        
    Returns:
        Path to the task-specific workspace
    """
    return get_task_workspaces_path(user_id) / f"{task_id}_{repo_slug}"


async def create_task_workspace(
    db: Session,
    user: User,
    repo_slug: str,
    branch: str,
    task_id: str,
) -> Path:
    """
    Create a clean clone workspace for a specific task.
    
    This creates an isolated clone of the repository at the correct branch,
    ensuring no uncommitted changes or conflicts from other work. This is
    the recommended approach for agent-driven code changes.
    
    Args:
        db: Database session
        user: User model instance
        repo_slug: The repository slug
        branch: The branch to checkout
        task_id: Unique identifier for the task
        
    Returns:
        Path to the clean task workspace
        
    Raises:
        WorkspaceError: If workspace creation fails
    """
    user_id = str(user.id)
    
    # Ensure task workspaces directory exists
    task_workspaces_path = get_task_workspaces_path(user_id)
    task_workspaces_path.mkdir(parents=True, exist_ok=True)
    
    # Get the task workspace path
    task_workspace_path = get_task_workspace_path(user_id, task_id, repo_slug)
    
    # Remove any existing workspace for this task (fresh start)
    if task_workspace_path.exists():
        logger.info(f"Removing existing task workspace for task {task_id}")
        shutil.rmtree(task_workspace_path)
    
    # Determine clone URL based on available credentials
    # Priority: 1. SSH key, 2. OAuth token, 3. Legacy HTTPS credentials
    
    if _use_ssh_for_clone():
        # Use SSH with configured key
        clone_url = _get_ssh_clone_url(repo_slug)
        logger.info(f"Using SSH key for task workspace clone of {repo_slug}")
    else:
        # Try OAuth token
        access_token = await get_valid_access_token(db, user)
        
        if access_token:
            clone_url = f"https://x-token-auth:{access_token}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
            logger.info(f"Using OAuth token for task workspace clone of {repo_slug}")
        else:
            # Fallback to legacy credentials (for local development)
            legacy_creds = _get_clone_credentials()
            if legacy_creds:
                username, password = legacy_creds
                clone_url = f"https://{username}:{password}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
                logger.info(f"Using legacy credentials for task workspace clone of {repo_slug}")
            else:
                raise WorkspaceError(
                    "Bitbucket authentication not configured. Please either:\n"
                    "1. Set GIT_SSH_KEY_PATH in .env for SSH authentication, or\n"
                    "2. Connect your Bitbucket account in Settings (OAuth), or\n"
                    "3. Set BITBUCKET_USERNAME and BITBUCKET_APP_PASSWORD in .env"
                )
    
    # Clone the repository with the specific branch
    # Use --single-branch to only fetch the needed branch (faster)
    command = [
        "git", "clone",
        "--depth", "50",
        "--single-branch",
        "--branch", branch,
        clone_url,
        str(task_workspace_path)
    ]
    
    logger.info(f"Creating clean task workspace for task {task_id}: {repo_slug}@{branch}")
    stdout, stderr, returncode = await run_git_command(
        command,
        task_workspaces_path,
        timeout=120  # Allow more time for clone
    )
    
    if returncode != 0:
        # If branch doesn't exist remotely, clone default and checkout
        logger.warning(f"Branch {branch} not found, trying default clone: {stderr}")
        command = [
            "git", "clone",
            "--depth", "50",
            clone_url,
            str(task_workspace_path)
        ]
        stdout, stderr, returncode = await run_git_command(
            command,
            task_workspaces_path,
            timeout=120
        )
        
        if returncode != 0:
            raise WorkspaceError(f"Failed to clone {repo_slug} for task {task_id}: {stderr}")
        
        # Fetch and checkout the branch
        await run_git_command(
            ["git", "fetch", "origin", branch],
            task_workspace_path
        )
        stdout, stderr, returncode = await run_git_command(
            ["git", "checkout", "-b", branch, f"origin/{branch}"],
            task_workspace_path
        )
        if returncode != 0:
            raise WorkspaceError(f"Failed to checkout branch {branch}: {stderr}")
    
    logger.info(f"Successfully created task workspace for {task_id} at {task_workspace_path}")
    
    # Initialize git submodules
    logger.info(f"Initializing git submodules for task workspace {task_id}...")
    stdout, stderr, returncode = await run_git_command(
        ["git", "submodule", "update", "--init", "--recursive"],
        task_workspace_path,
        timeout=300  # Submodule init can take a while
    )
    if returncode != 0:
        logger.warning(f"Failed to initialize submodules for task {task_id}: {stderr}")
    else:
        logger.info(f"Submodules initialized for task {task_id}")
    
    # Configure the repo with user info
    await configure_repo_for_user(user, task_workspace_path)
    
    return task_workspace_path


async def cleanup_task_workspace(user_id: str, task_id: str, repo_slug: str) -> None:
    """
    Delete a task-specific workspace after it's no longer needed.
    
    This should be called after the task is completed (either successfully
    committed/pushed or cancelled/rejected).
    
    Args:
        user_id: The user's ID
        task_id: The task ID
        repo_slug: The repository slug
    """
    task_workspace_path = get_task_workspace_path(user_id, task_id, repo_slug)
    
    if task_workspace_path.exists():
        try:
            shutil.rmtree(task_workspace_path)
            logger.info(f"Cleaned up task workspace for task {task_id}")
        except Exception as e:
            logger.warning(f"Failed to cleanup task workspace for {task_id}: {e}")


async def cleanup_old_task_workspaces(user_id: str, max_age_hours: int = 24) -> int:
    """
    Clean up old task workspaces that are older than the specified age.
    
    This helps prevent disk space accumulation from abandoned tasks.
    
    Args:
        user_id: The user's ID
        max_age_hours: Maximum age in hours before cleanup
        
    Returns:
        Number of workspaces cleaned up
    """
    task_workspaces_path = get_task_workspaces_path(user_id)
    
    if not task_workspaces_path.exists():
        return 0
    
    cleanup_count = 0
    cutoff_time = datetime.now().timestamp() - (max_age_hours * 3600)
    
    for entry in task_workspaces_path.iterdir():
        if entry.is_dir():
            try:
                # Check modification time
                mtime = entry.stat().st_mtime
                if mtime < cutoff_time:
                    shutil.rmtree(entry)
                    logger.info(f"Cleaned up old task workspace: {entry.name}")
                    cleanup_count += 1
            except Exception as e:
                logger.warning(f"Failed to cleanup old workspace {entry.name}: {e}")
    
    return cleanup_count


async def commit_task_changes(
    db: Session,
    user: User,
    repo_slug: str,
    task_id: str,
    commit_message: str,
) -> str:
    """
    Stage and commit changes in a task workspace.
    
    Args:
        db: Database session
        user: User model instance
        repo_slug: The repository slug
        task_id: The task ID
        commit_message: The commit message
        
    Returns:
        The commit hash
    """
    user_id = str(user.id)
    task_workspace_path = get_task_workspace_path(user_id, task_id, repo_slug)
    
    if not task_workspace_path.exists():
        raise WorkspaceError(f"Task workspace for {task_id} not found")
    
    # Stage all changes
    await run_git_command(["git", "add", "-A"], task_workspace_path)
    
    # Check if there are changes to commit
    stdout, stderr, returncode = await run_git_command(
        ["git", "status", "--porcelain"],
        task_workspace_path
    )
    
    if not stdout.strip():
        raise WorkspaceError("No changes to commit")
    
    # Commit
    stdout, stderr, returncode = await run_git_command(
        ["git", "commit", "-m", commit_message],
        task_workspace_path
    )
    
    if returncode != 0:
        raise WorkspaceError(f"Failed to commit: {stderr}")
    
    # Get commit hash
    stdout, stderr, returncode = await run_git_command(
        ["git", "rev-parse", "--short", "HEAD"],
        task_workspace_path
    )
    
    commit_hash = stdout.strip()
    logger.info(f"Created commit {commit_hash} in task workspace for {task_id}")
    return commit_hash


async def push_task_changes(
    db: Session,
    user: User,
    repo_slug: str,
    task_id: str,
    branch: str,
    max_retries: int = 3,
) -> None:
    """
    Push changes from a task workspace to the remote repository.
    
    Uses branch-level locking to serialize push operations and prevent
    conflicts when multiple tasks on the same branch are approved concurrently.
    If the remote has new commits, automatically fetches and rebases before pushing.
    
    Args:
        db: Database session
        user: User model instance
        repo_slug: The repository slug
        task_id: The task ID
        branch: The branch to push
        max_retries: Maximum number of fetch/rebase/push retry attempts
    """
    user_id = str(user.id)
    task_workspace_path = get_task_workspace_path(user_id, task_id, repo_slug)
    
    if not task_workspace_path.exists():
        raise WorkspaceError(f"Task workspace for {task_id} not found")
    
    # Determine remote URL based on available credentials
    # Priority: 1. SSH key, 2. OAuth token, 3. Legacy HTTPS credentials
    
    if _use_ssh_for_clone():
        remote_url = _get_ssh_clone_url(repo_slug)
    else:
        access_token = await get_valid_access_token(db, user)
        
        if access_token:
            remote_url = f"https://x-token-auth:{access_token}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
        else:
            legacy_creds = _get_clone_credentials()
            if legacy_creds:
                username, password = legacy_creds
                remote_url = f"https://{username}:{password}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
            else:
                raise WorkspaceError("Bitbucket account not connected")
    
    # Update remote URL
    await run_git_command(
        ["git", "remote", "set-url", "origin", remote_url],
        task_workspace_path
    )
    
    # Acquire branch lock to serialize push operations
    branch_lock = await BranchLockManager.get_lock(user_id, repo_slug, branch)
    
    async with branch_lock:
        logger.info(f"Acquired branch lock for {branch}, pushing from task {task_id}...")
        
        for attempt in range(max_retries):
            # Fetch latest changes from remote
            logger.info(f"Fetching latest changes for {branch} (attempt {attempt + 1}/{max_retries})...")
            stdout, stderr, returncode = await run_git_command(
                ["git", "fetch", "origin", branch],
                task_workspace_path
            )
            
            if returncode != 0:
                logger.warning(f"Failed to fetch: {stderr}")
                # Continue anyway, push might still work
            
            # Check if we're behind the remote
            stdout, stderr, returncode = await run_git_command(
                ["git", "rev-list", "--count", f"HEAD..origin/{branch}"],
                task_workspace_path
            )
            
            behind_count = int(stdout.strip()) if stdout.strip().isdigit() else 0
            
            if behind_count > 0:
                logger.info(f"Branch is {behind_count} commits behind remote, rebasing...")
                
                # Rebase our commit on top of the remote
                stdout, stderr, returncode = await run_git_command(
                    ["git", "rebase", f"origin/{branch}"],
                    task_workspace_path
                )
                
                if returncode != 0:
                    # Rebase failed - likely a conflict
                    # Abort the rebase and report the error
                    await run_git_command(
                        ["git", "rebase", "--abort"],
                        task_workspace_path
                    )
                    raise WorkspaceError(
                        f"Rebase failed due to conflicts. Another task may have modified the same files. "
                        f"Please resolve manually or retry the task. Details: {stderr}"
                    )
                
                logger.info(f"Successfully rebased onto origin/{branch}")
            
            # Push
            logger.info(f"Pushing {branch} from task workspace for {task_id}...")
            stdout, stderr, returncode = await run_git_command(
                ["git", "push", "origin", branch],
                task_workspace_path
            )
            
            if returncode == 0:
                logger.info(f"Successfully pushed {branch} from task workspace for {task_id}")
                return
            
            # Check if it's a "fetch first" error (another push happened between our fetch and push)
            if "fetch first" in stderr or "non-fast-forward" in stderr:
                if attempt < max_retries - 1:
                    logger.warning(f"Push rejected, remote changed. Retrying... ({attempt + 1}/{max_retries})")
                    continue
            
            # Other error or max retries reached
            raise WorkspaceError(f"Failed to push after {attempt + 1} attempts: {stderr}")
        
        raise WorkspaceError(f"Failed to push after {max_retries} attempts")


async def get_task_workspace_diff(user_id: str, task_id: str, repo_slug: str) -> tuple[str, str]:
    """
    Get the diff of changes in a task workspace.
    
    Args:
        user_id: The user's ID
        task_id: The task ID
        repo_slug: The repository slug
        
    Returns:
        Tuple of (staged_diff, unstaged_diff)
    """
    task_workspace_path = get_task_workspace_path(user_id, task_id, repo_slug)
    
    if not task_workspace_path.exists():
        raise WorkspaceError(f"Task workspace for {task_id} not found")
    
    # Get staged diff
    stdout_staged, _, _ = await run_git_command(
        ["git", "diff", "--cached"],
        task_workspace_path
    )
    
    # Get unstaged diff
    stdout_unstaged, _, _ = await run_git_command(
        ["git", "diff"],
        task_workspace_path
    )
    
    return stdout_staged, stdout_unstaged
