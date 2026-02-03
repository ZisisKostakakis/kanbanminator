"""
Cursor Agent Trigger Service

Triggers Cursor Agent with Opus 4.5 to process PR comments.
The agent uses the existing Bitbucket MCP tools for context and operations.
"""

import os
import json
import asyncio
import subprocess
import logging
from typing import Optional, Callable
from pathlib import Path

from services.bitbucket_sync import BitbucketSyncService

logger = logging.getLogger(__name__)

# Base path for local repository clones
REPOS_BASE_PATH = Path(os.getenv("REPOS_BASE_PATH", os.path.expanduser("~/Documents/example-workspace")))

# Repository slug to local path mapping
REPO_PATHS = {
    "service-a": REPOS_BASE_PATH / "service-a",
    "service-b": REPOS_BASE_PATH / "service-b",
    "service-d": REPOS_BASE_PATH / "service-d",
    "service-c": REPOS_BASE_PATH / "service-c",
    "service-e": REPOS_BASE_PATH / "service-e",
    "service-f": REPOS_BASE_PATH / "service-f",
}


class AgentTrigger:
    """
    Triggers Cursor Agent to process PR comment tasks.
    
    The agent workflow:
    1. Switch to the correct branch in the local repo
    2. Use Bitbucket MCP tools to get context
    3. Make code changes or draft rejection
    4. Return results for human review
    """
    
    def __init__(self):
        self.repos_base = REPOS_BASE_PATH
    
    def _get_repo_path(self, repo_slug: str) -> Path:
        """Get local path for a repository."""
        return REPO_PATHS.get(repo_slug, self.repos_base / repo_slug)
    
    async def _run_git_command(self, repo_path: Path, *args: str) -> tuple[bool, str]:
        """Run a git command in the repository directory."""
        try:
            result = subprocess.run(
                ["git", *args],
                cwd=repo_path,
                capture_output=True,
                text=True,
                timeout=60,
            )
            return result.returncode == 0, result.stdout or result.stderr
        except Exception as e:
            return False, str(e)
    
    async def _switch_branch(self, repo_path: Path, branch: str) -> bool:
        """Switch to the specified branch, fetching if necessary."""
        # Fetch latest
        await self._run_git_command(repo_path, "fetch", "origin")
        
        # Try to checkout the branch
        success, output = await self._run_git_command(repo_path, "checkout", branch)
        if success:
            # Pull latest changes
            await self._run_git_command(repo_path, "pull", "origin", branch)
            return True
        
        # Try checking out from origin
        success, output = await self._run_git_command(
            repo_path, "checkout", "-b", branch, f"origin/{branch}"
        )
        return success
    
    async def _get_current_branch(self, repo_path: Path) -> str:
        """Get the current branch name."""
        success, output = await self._run_git_command(repo_path, "branch", "--show-current")
        return output.strip() if success else ""
    
    async def _get_file_diff(self, repo_path: Path) -> str:
        """Get the current uncommitted diff."""
        success, output = await self._run_git_command(repo_path, "diff")
        return output if success else ""
    
    async def fix_code(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        comment_content: str,
        file_path: Optional[str] = None,
        line_number: Optional[int] = None,
        custom_instructions: Optional[str] = None,
        progress_callback: Optional[Callable] = None,
    ) -> dict:
        """
        Trigger Cursor Agent CLI to fix code based on PR comment.
        
        Args:
            progress_callback: Optional async callback(stage: str, percent: int) for progress updates
        
        Returns dict with proposed changes including the diff.
        """
        repo_path = self._get_repo_path(repo_slug)
        
        # Report progress: switching branch
        if progress_callback:
            await progress_callback("switching_branch", 10)
        
        # Get the PR branch name from Bitbucket
        try:
            from services.bitbucket_sync import BitbucketSyncService
            bitbucket = BitbucketSyncService()
            pr_details = await bitbucket.get_pr_details(repo_slug, pr_id)
            pr_branch = pr_details.get("source_branch", "")
            
            if pr_branch:
                # Switch to the PR branch
                await self._switch_branch(repo_path, pr_branch)
                logger.info(f"Switched to branch {pr_branch} in {repo_path}")
        except Exception as e:
            logger.warning(f"Could not switch branch: {e}")
        
        # Report progress: analyzing context
        if progress_callback:
            await progress_callback("analyzing_context", 20)
        
        # Build the prompt for Cursor Agent
        prompt = self._build_fix_agent_prompt(
            repo_slug=repo_slug,
            pr_id=pr_id,
            comment_id=comment_id,
            comment_content=comment_content,
            file_path=file_path,
            line_number=line_number,
            custom_instructions=custom_instructions,
        )
        
        # Report progress: generating fix
        if progress_callback:
            await progress_callback("generating_fix", 30)
        
        # Call cursor-agent to make the changes
        try:
            agent_output = await self._call_cursor_agent_for_fix(
                prompt=prompt,
                repo_path=repo_path,
                progress_callback=progress_callback,
            )
            
            # Get the diff of changes made
            diff = await self._get_file_diff(repo_path)
            
            # Also get staged diff
            staged_diff = await self._get_staged_diff(repo_path)
            
            combined_diff = ""
            if staged_diff:
                combined_diff += "=== Staged Changes ===\n" + staged_diff + "\n"
            if diff:
                combined_diff += "=== Unstaged Changes ===\n" + diff
            
            if not combined_diff:
                # No changes were made
                return {
                    "type": "code_fix",
                    "status": "no_changes",
                    "stage": "completed",
                    "progress": 100,
                    "message": "Agent completed but no code changes were made.",
                    "agent_output": agent_output,
                    "repo_path": str(repo_path),
                    "file_path": file_path,
                }
            
            # Report progress: completed
            if progress_callback:
                await progress_callback("completed", 100)
            
            return {
                "type": "code_fix",
                "status": "ready",
                "stage": "completed",
                "progress": 100,
                "diff": combined_diff,
                "agent_output": agent_output,
                "repo_path": str(repo_path),
                "file_path": file_path,
                "line_number": line_number,
                "message": "Code changes ready for review.",
            }
            
        except Exception as e:
            logger.error(f"Failed to fix code with cursor-agent: {e}", exc_info=True)
            
            # Report progress: completed (with error)
            if progress_callback:
                await progress_callback("completed", 100)
            
            return {
                "type": "code_fix",
                "status": "error",
                "stage": "completed",
                "progress": 100,
                "error": str(e),
                "repo_path": str(repo_path),
                "file_path": file_path,
                "message": f"Agent failed: {str(e)}",
            }
    
    async def _get_staged_diff(self, repo_path: Path) -> str:
        """Get the staged (cached) diff."""
        success, output = await self._run_git_command(repo_path, "diff", "--cached")
        return output if success else ""
    
    async def _call_cursor_agent_for_fix(
        self,
        prompt: str,
        repo_path: Path,
        progress_callback: Optional[Callable] = None,
    ) -> str:
        """
        Call cursor-agent CLI to make code changes.
        
        Uses headless mode with --print and --workspace pointed to the repo.
        The agent has full access to make edits.
        """
        # Build the command
        cmd = [
            "cursor-agent",
            "--print",
            "--output-format", "text",
            "--workspace", str(repo_path),
            "--approve-mcps",  # Auto-approve MCP servers
            "--force",  # Allow commands
            prompt
        ]
        
        logger.info(f"Calling cursor-agent for fix in {repo_path}")
        logger.info(f"Prompt: {prompt[:200]}...")
        
        if progress_callback:
            await progress_callback("generating_fix", 50)
        
        try:
            # Run cursor-agent asynchronously with longer timeout for code changes
            process = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            
            stdout, stderr = await asyncio.wait_for(
                process.communicate(),
                timeout=180  # 3 minute timeout for code changes
            )
            
            if progress_callback:
                await progress_callback("generating_fix", 80)
            
            if process.returncode != 0:
                error_msg = stderr.decode() if stderr else "Unknown error"
                logger.error(f"cursor-agent failed with code {process.returncode}: {error_msg}")
                raise Exception(f"cursor-agent failed: {error_msg}")
            
            result = stdout.decode().strip()
            logger.info(f"cursor-agent completed. Output length: {len(result)} chars")
            
            return result
            
        except asyncio.TimeoutError:
            logger.error("cursor-agent timed out after 180 seconds")
            raise Exception("cursor-agent timed out - the fix may be too complex")
    
    def _build_fix_agent_prompt(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        comment_content: str,
        file_path: Optional[str],
        line_number: Optional[int],
        custom_instructions: Optional[str],
    ) -> str:
        """Build the prompt for cursor-agent to fix code."""
        location = ""
        if file_path:
            location = f"\nFile: {file_path}"
            if line_number:
                location += f" (line {line_number})"
        
        extra = ""
        if custom_instructions:
            extra = f"\n\nAdditional instructions from user: {custom_instructions}"
        
        return f"""You are addressing a PR review comment. Make the necessary code changes to address the feedback.

Repository: {repo_slug}
PR ID: {pr_id}
Comment ID: {comment_id}{location}

Reviewer's Comment:
{comment_content}
{extra}

Instructions:
1. First, use the Bitbucket MCP tool get_task_context("{repo_slug}", {pr_id}, {comment_id}) to get full context including the code snippet
2. Read the relevant file(s) to understand the current code
3. Make the minimal, targeted changes needed to address the comment
4. Stage your changes with git add (but DO NOT commit)
5. Provide a brief summary of what you changed

Focus on making clean, minimal changes that directly address the feedback. Do not make unrelated changes."""
    
    async def draft_rejection(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        comment_content: str,
        reason: Optional[str] = None,
        progress_callback: Optional[Callable] = None,
    ) -> dict:
        """
        Draft a rejection response for a PR comment using cursor-agent CLI.
        
        Args:
            progress_callback: Optional async callback(stage: str, percent: int) for progress updates
        
        Returns dict with rejection message draft.
        """
        # Report progress: analyzing context
        if progress_callback:
            await progress_callback("analyzing_context", 20)
        
        # Report progress: generating response
        if progress_callback:
            await progress_callback("generating_fix", 40)
        
        # Build prompt for cursor-agent
        prompt = self._build_rejection_agent_prompt(
            comment_content=comment_content,
            reason=reason,
        )
        
        # Call cursor-agent CLI to generate the rejection message
        try:
            draft_text = await self._call_cursor_agent(prompt, progress_callback)
        except Exception as e:
            logger.error(f"Failed to generate rejection with cursor-agent: {e}")
            # Fallback to simple template if cursor-agent fails
            if reason:
                draft_text = f"Thank you for the feedback. {reason}"
            else:
                draft_text = "Thank you for the suggestion. After review, we've decided not to implement this change at this time."
        
        # Report progress: completed
        if progress_callback:
            await progress_callback("completed", 100)
        
        return {
            "type": "rejection",
            "status": "ready",
            "stage": "completed",
            "progress": 100,
            "message": draft_text,  # This is the actual message that will be posted
        }
    
    async def _call_cursor_agent(
        self, 
        prompt: str, 
        progress_callback: Optional[Callable] = None
    ) -> str:
        """
        Call cursor-agent CLI to generate text.
        
        Uses headless mode with --print for non-interactive use.
        """
        import shlex
        
        # Build the command
        cmd = [
            "cursor-agent",
            "--print",
            "--output-format", "text",
            "--mode", "ask",  # Read-only Q&A mode
            prompt
        ]
        
        logger.info(f"Calling cursor-agent with prompt: {prompt[:100]}...")
        
        if progress_callback:
            await progress_callback("generating_fix", 60)
        
        try:
            # Run cursor-agent asynchronously
            process = await asyncio.create_subprocess_exec(
                *cmd,
                stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE,
            )
            
            stdout, stderr = await asyncio.wait_for(
                process.communicate(),
                timeout=60  # 60 second timeout
            )
            
            if process.returncode != 0:
                error_msg = stderr.decode() if stderr else "Unknown error"
                logger.error(f"cursor-agent failed with code {process.returncode}: {error_msg}")
                raise Exception(f"cursor-agent failed: {error_msg}")
            
            result = stdout.decode().strip()
            
            if progress_callback:
                await progress_callback("generating_fix", 90)
            
            logger.info(f"cursor-agent generated response: {result[:100]}...")
            return result
            
        except asyncio.TimeoutError:
            logger.error("cursor-agent timed out after 60 seconds")
            raise Exception("cursor-agent timed out")
    
    def _build_rejection_agent_prompt(
        self,
        comment_content: str,
        reason: Optional[str],
    ) -> str:
        """Build the prompt for cursor-agent to generate a rejection response."""
        reason_context = f"\n\nReason for declining: {reason}" if reason else ""
        
        return f"""Generate a polite, professional reply to decline this PR review comment. 
The response should be concise (2-4 sentences), thank the reviewer, and explain why the suggestion won't be implemented.

Reviewer's comment:
{comment_content}
{reason_context}

Write ONLY the reply text, no explanation or markdown formatting. Keep it professional and respectful."""
    
    async def commit_and_push(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        proposed_changes: dict,
        commit_message: Optional[str] = None,
    ) -> dict:
        """
        Commit and push the approved changes.
        
        Returns dict with commit hash.
        """
        repo_path = self._get_repo_path(repo_slug)
        
        # Generate commit message if not provided
        if not commit_message:
            commit_message = f"Address PR #{pr_id} comment #{comment_id}"
        
        # Stage all changes
        success, output = await self._run_git_command(repo_path, "add", "-A")
        if not success:
            return {"error": f"Failed to stage changes: {output}"}
        
        # Commit
        success, output = await self._run_git_command(
            repo_path, "commit", "-m", commit_message
        )
        if not success:
            return {"error": f"Failed to commit: {output}"}
        
        # Get commit hash
        success, commit_hash = await self._run_git_command(
            repo_path, "rev-parse", "--short", "HEAD"
        )
        commit_hash = commit_hash.strip() if success else "unknown"
        
        # Push
        branch = await self._get_current_branch(repo_path)
        success, output = await self._run_git_command(
            repo_path, "push", "origin", branch
        )
        if not success:
            return {"error": f"Failed to push: {output}", "commit_hash": commit_hash}
        
        return {
            "success": True,
            "commit_hash": commit_hash,
            "branch": branch,
            "message": f"Committed and pushed: {commit_hash}",
        }
    
    async def post_rejection(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        rejection_message: str,
    ) -> dict:
        """
        Post a rejection reply to the comment and resolve it.
        
        This method:
        1. Posts the rejection message as a reply to the comment
        2. Resolves the comment thread on Bitbucket
        """
        if not rejection_message:
            rejection_message = "Thank you for the feedback. After review, we've decided not to implement this change at this time."
        
        bitbucket = BitbucketSyncService()
        
        try:
            result = await bitbucket.post_reply_and_resolve(
                repo_slug=repo_slug,
                pr_id=pr_id,
                comment_id=comment_id,
                message=rejection_message,
                for_author=True
            )
            
            if result.get("success"):
                logger.info(f"Posted rejection and resolved comment {comment_id} on PR #{pr_id}")
                return {
                    "success": True,
                    "message": "Rejection reply posted and comment resolved",
                    "reply_comment_id": result.get("reply_comment_id"),
                    "resolved": result.get("resolved", True),
                }
            elif result.get("partial_success"):
                logger.warning(f"Posted rejection but failed to resolve comment {comment_id}: {result.get('error')}")
                return {
                    "partial_success": True,
                    "message": result.get("message"),
                    "reply_comment_id": result.get("reply_comment_id"),
                    "error": result.get("error"),
                }
            else:
                logger.error(f"Failed to post rejection for comment {comment_id}: {result}")
                return {
                    "success": False,
                    "error": result.get("error") or result.get("details") or "Unknown error",
                    "message": "Failed to post rejection reply",
                }
        except Exception as e:
            logger.error(f"Exception posting rejection for comment {comment_id}: {e}", exc_info=True)
            return {
                "success": False,
                "error": str(e),
                "message": "Failed to post rejection reply",
            }
    
    async def resolve_comment(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        reply_message: Optional[str] = None,
    ) -> dict:
        """
        Post a reply to a comment on Bitbucket and resolve it.
        
        This is used after committing code changes to mark the comment as addressed.
        
        Args:
            repo_slug: Repository slug
            pr_id: Pull request ID
            comment_id: Comment ID to resolve
            reply_message: Optional message to post as a reply before resolving
            
        Returns:
            Dict with success status
        """
        bitbucket = BitbucketSyncService()
        
        try:
            if reply_message:
                result = await bitbucket.post_reply_and_resolve(
                    repo_slug=repo_slug,
                    pr_id=pr_id,
                    comment_id=comment_id,
                    message=reply_message,
                    for_author=True
                )
            else:
                # If no reply message, just resolve
                result = await bitbucket.resolve_comment(
                    repo_slug=repo_slug,
                    pr_id=pr_id,
                    comment_id=comment_id,
                    for_author=True
                )
            
            if result.get("success"):
                resolved = result.get("resolved", True)  # Default to True if not specified
                logger.info(f"Resolved comment {comment_id} on PR #{pr_id}")
                return {
                    "success": True, 
                    "message": result.get("message", "Comment resolved"),
                    "resolved": resolved,
                }
            else:
                logger.error(f"Failed to resolve comment {comment_id}: {result}")
                return {
                    "success": False,
                    "error": result.get("error") or result.get("details") or "Unknown error",
                }
        except Exception as e:
            logger.error(f"Exception resolving comment {comment_id}: {e}", exc_info=True)
            return {"success": False, "error": str(e)}
    
    def _build_fix_prompt(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        comment_content: str,
        file_path: Optional[str],
        line_number: Optional[int],
        custom_instructions: Optional[str],
    ) -> str:
        """Build the prompt for the Cursor Agent to fix code."""
        location = ""
        if file_path:
            location = f"\nLocation: {file_path}"
            if line_number:
                location += f" (line {line_number})"
        
        extra = ""
        if custom_instructions:
            extra = f"\n\nAdditional instructions: {custom_instructions}"
        
        return f"""
You are addressing a PR review comment. Use the Bitbucket MCP tools to get full context.

Repository: {repo_slug}
PR ID: {pr_id}
Comment ID: {comment_id}{location}

Reviewer's Comment:
{comment_content}
{extra}

Steps:
1. Call get_task_context("{repo_slug}", {pr_id}, {comment_id}) to get full context
2. Read the relevant file(s) to understand the code
3. Make the necessary changes to address the comment
4. Stage your changes but DO NOT commit yet
5. The changes will be reviewed before committing

Focus on making minimal, targeted changes that directly address the feedback.
        """.strip()
    
    def _build_rejection_prompt(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        comment_content: str,
        reason: Optional[str],
    ) -> str:
        """Build the prompt for the Cursor Agent to draft a rejection."""
        context = ""
        if reason:
            context = f"\n\nReason for rejection: {reason}"
        
        return f"""
You are drafting a polite rejection response for a PR review comment.

Repository: {repo_slug}
PR ID: {pr_id}
Comment ID: {comment_id}

Reviewer's Comment:
{comment_content}
{context}

Draft a professional, respectful response that:
1. Thanks the reviewer for their feedback
2. Explains why the suggestion won't be implemented
3. Provides technical reasoning if applicable
4. Remains open to further discussion

Keep the response concise but complete.
        """.strip()
