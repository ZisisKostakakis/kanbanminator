"""
Cursor Agent Trigger Service

Triggers Cursor Agent with Opus 4.5 to process PR comments.
The agent uses the existing Bitbucket MCP tools for context and operations.

Supports two modes:
1. Per-user workspaces: Pass user and db to constructor (for multi-tenant deployment)
2. Legacy local repos: No arguments (uses REPOS_BASE_PATH environment variable)
"""

import os
import pty
import select
import json
import asyncio
import subprocess
import logging
from typing import Optional, Callable, TYPE_CHECKING
from pathlib import Path

from services.bitbucket_sync import BitbucketSyncService

if TYPE_CHECKING:
    from sqlalchemy.orm import Session
    from models import User

logger = logging.getLogger(__name__)

# Base path for local repository clones (legacy mode)
REPOS_BASE_PATH = Path(os.getenv("REPOS_BASE_PATH", os.path.expanduser("~/Documents/example-workspace")))

# Repository slug to local path mapping (legacy mode)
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
    1. Create a clean clone workspace for the task (avoids uncommitted changes)
    2. Use Bitbucket MCP tools to get context
    3. Make code changes or draft rejection
    4. Return results for human review
    
    Supports two modes:
    - Per-user workspaces: Pass user and db to constructor
    - Legacy mode: No arguments (uses global REPOS_BASE_PATH)
    
    IMPORTANT: For sync/rebase operations, the agent ALWAYS creates a fresh clone
    workspace to prevent modifying the user's local project directory. This protects
    against accidental changes to uncommitted work in the user's actual working
    directory. The fresh clone is cleaned up after the operation completes.
    """
    
    def __init__(
        self, 
        user: Optional["User"] = None, 
        db: Optional["Session"] = None,
    ):
        """
        Initialize the agent trigger.
        
        Args:
            user: Optional User model for per-user workspace
            db: Optional database session for workspace operations
        """
        self.user = user
        self.db = db
        self.repos_base = REPOS_BASE_PATH
        # Track active task workspace for cleanup
        self._current_task_workspace: Optional[dict] = None
    
    def _get_repo_path(self, repo_slug: str) -> Path:
        """Get local path for a repository (for legacy mode or reference)."""
        if self.user:
            # Per-user workspace mode
            from services.workspace_manager import get_repo_path
            return get_repo_path(str(self.user.id), repo_slug)
        else:
            # Legacy mode
            return REPO_PATHS.get(repo_slug, self.repos_base / repo_slug)
    
    def _get_task_workspace_path(self, repo_slug: str, task_id: str) -> Path:
        """Get the path to a task-specific workspace."""
        if self.user:
            from services.workspace_manager import get_task_workspace_path
            return get_task_workspace_path(str(self.user.id), task_id, repo_slug)
        else:
            # Legacy mode - use a task subfolder in repos base
            return self.repos_base / "task_workspaces" / f"{task_id}_{repo_slug}"
    
    async def _ensure_repo_synced(
        self, 
        repo_slug: str, 
        branch: str, 
        task_id: Optional[str] = None,
        require_fresh_clone: bool = False,
    ) -> Path:
        """
        Ensure a clean workspace exists for the task.
        
        For per-user mode with task_id, creates a fresh clone to avoid
        uncommitted changes and conflicts.
        For legacy mode with require_fresh_clone=True, creates a temporary
        clone to protect the user's local working directory.
        
        IMPORTANT: For sync/rebase operations, always set require_fresh_clone=True
        to prevent modifying the user's local project.
        
        Args:
            repo_slug: Repository slug
            branch: Branch to checkout
            task_id: Optional task ID for creating isolated workspace
            require_fresh_clone: If True, always create a fresh clone even in legacy mode.
                               This should be True for sync/rebase operations.
            
        Returns:
            Path to the workspace
        """
        if self.user and self.db and task_id:
            # Per-user workspace mode with task ID - create clean clone
            from services.workspace_manager import create_task_workspace
            
            logger.info(f"Creating clean task workspace for task {task_id}: {repo_slug}@{branch}")
            workspace_path = await create_task_workspace(
                self.db, self.user, repo_slug, branch, task_id
            )
            
            # Store task workspace info for later cleanup
            self._current_task_workspace = {
                "task_id": task_id,
                "repo_slug": repo_slug,
                "branch": branch,
                "path": workspace_path,
            }
            
            return workspace_path
        elif self.user and self.db:
            # Per-user workspace mode without task ID - use sync (fallback)
            from services.workspace_manager import sync_repository
            return await sync_repository(self.db, self.user, repo_slug, branch)
        else:
            # Legacy mode
            if require_fresh_clone and task_id:
                # Create a temporary clone to avoid modifying user's local project
                # This is CRITICAL for sync/rebase operations
                workspace_path = await self._create_legacy_task_workspace(repo_slug, branch, task_id)
                
                # Store task workspace info for later cleanup
                self._current_task_workspace = {
                    "task_id": task_id,
                    "repo_slug": repo_slug,
                    "branch": branch,
                    "path": workspace_path,
                }
                
                return workspace_path
            else:
                # Legacy mode without fresh clone requirement - switch branch in existing repo
                repo_path = self._get_repo_path(repo_slug)
                await self._switch_branch(repo_path, branch)
                return repo_path
    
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
    
    async def _create_legacy_task_workspace(
        self,
        repo_slug: str,
        branch: str,
        task_id: str,
    ) -> Path:
        """
        Create a fresh clone workspace for legacy mode operations.
        
        This creates an isolated clone in a temporary directory to prevent
        sync/rebase operations from modifying the user's actual project directory.
        
        IMPORTANT: This is a safety measure - sync/rebase operations should NEVER
        modify the user's local working directory as it may have uncommitted changes.
        
        Args:
            repo_slug: Repository slug
            branch: Branch to checkout
            task_id: Unique task identifier
            
        Returns:
            Path to the fresh clone workspace
        """
        import shutil
        
        # Create task workspace directory under REPOS_BASE_PATH/task_workspaces
        task_workspaces_dir = self.repos_base / "task_workspaces"
        task_workspaces_dir.mkdir(parents=True, exist_ok=True)
        
        workspace_path = task_workspaces_dir / f"{task_id}_{repo_slug}"
        
        # Remove any existing workspace for this task (fresh start)
        if workspace_path.exists():
            logger.info(f"Removing existing legacy task workspace for task {task_id}")
            shutil.rmtree(workspace_path)
        
        # Get clone URL from environment (legacy mode uses BITBUCKET credentials)
        bitbucket_workspace = os.getenv("BITBUCKET_WORKSPACE", "example-workspace")
        username = os.getenv("BITBUCKET_USERNAME", "")
        password = os.getenv("BITBUCKET_APP_PASSWORD", "")
        
        # Check for SSH key first
        ssh_key_path = os.getenv("GIT_SSH_KEY_PATH", "")
        if ssh_key_path:
            ssh_key_path = os.path.expanduser(ssh_key_path)
        
        if ssh_key_path and os.path.exists(ssh_key_path):
            # Use SSH
            clone_url = f"git@bitbucket.org:{bitbucket_workspace}/{repo_slug}.git"
            env = {"GIT_SSH_COMMAND": f"ssh -i {ssh_key_path} -o StrictHostKeyChecking=no"}
        elif username and password:
            # Use HTTPS with credentials
            from urllib.parse import quote
            clone_url = f"https://{quote(username, safe='')}:{quote(password, safe='')}@bitbucket.org/{bitbucket_workspace}/{repo_slug}.git"
            env = None
        else:
            raise Exception(
                "Bitbucket credentials not configured for legacy mode. "
                "Set BITBUCKET_USERNAME and BITBUCKET_APP_PASSWORD or GIT_SSH_KEY_PATH."
            )
        
        # Clone the repository
        logger.info(f"Creating fresh clone for task {task_id}: {repo_slug}@{branch}")
        
        try:
            # Use subprocess for clone since we need specific env/cwd handling
            clone_cmd = [
                "git", "clone",
                "--depth", "50",
                "--single-branch",
                "--branch", branch,
                clone_url,
                str(workspace_path)
            ]
            
            full_env = os.environ.copy()
            if env:
                full_env.update(env)
            
            result = subprocess.run(
                clone_cmd,
                cwd=task_workspaces_dir,
                capture_output=True,
                text=True,
                timeout=120,
                env=full_env,
            )
            
            if result.returncode != 0:
                # Try cloning without branch specification (branch might not exist)
                logger.warning(f"Branch {branch} not found, trying default clone: {result.stderr}")
                clone_cmd = [
                    "git", "clone",
                    "--depth", "50",
                    clone_url,
                    str(workspace_path)
                ]
                result = subprocess.run(
                    clone_cmd,
                    cwd=task_workspaces_dir,
                    capture_output=True,
                    text=True,
                    timeout=120,
                    env=full_env,
                )
                
                if result.returncode != 0:
                    raise Exception(f"Failed to clone {repo_slug}: {result.stderr}")
                
                # Checkout the branch
                success, output = await self._run_git_command(
                    workspace_path, "fetch", "origin", branch
                )
                success, output = await self._run_git_command(
                    workspace_path, "checkout", "-b", branch, f"origin/{branch}"
                )
                if not success:
                    raise Exception(f"Failed to checkout branch {branch}: {output}")
            
            logger.info(f"Successfully created legacy task workspace at {workspace_path}")
            return workspace_path
            
        except subprocess.TimeoutExpired:
            raise Exception(f"Clone operation timed out for {repo_slug}")
        except Exception as e:
            # Cleanup partial clone on failure
            if workspace_path.exists():
                shutil.rmtree(workspace_path)
            raise
    
    async def _cleanup_legacy_task_workspace(self, task_id: str, repo_slug: str) -> None:
        """
        Clean up a legacy task workspace after completion.
        
        Args:
            task_id: The task ID
            repo_slug: The repository slug
        """
        import shutil
        
        task_workspaces_dir = self.repos_base / "task_workspaces"
        workspace_path = task_workspaces_dir / f"{task_id}_{repo_slug}"
        
        if workspace_path.exists():
            try:
                shutil.rmtree(workspace_path)
                logger.info(f"Cleaned up legacy task workspace for task {task_id}")
            except Exception as e:
                logger.warning(f"Failed to cleanup legacy task workspace: {e}")
    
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
        task_id: Optional[str] = None,
        log_callback: Optional[Callable] = None,
    ) -> dict:
        """
        Trigger Cursor Agent CLI to fix code based on PR comment.

        Uses a clean clone of the repository to avoid uncommitted changes
        and other conflicts. Each task gets its own isolated workspace.

        Args:
            repo_slug: Repository slug
            pr_id: Pull request ID
            comment_id: Comment ID
            comment_content: Content of the comment
            file_path: Optional file path for the comment
            line_number: Optional line number for the comment
            custom_instructions: Optional additional instructions
            progress_callback: Optional async callback(stage: str, percent: int) for progress updates
            task_id: Unique task identifier for creating isolated workspace
            log_callback: Optional async callback(line: str, stream_type: str) for streaming agent logs

        Returns dict with proposed changes including the diff.
        """
        from settings import is_demo_mode

        # Demo mode: return mock response
        if is_demo_mode():
            if progress_callback:
                await progress_callback("processing", 50)
            import asyncio
            await asyncio.sleep(2)  # Simulate processing
            if progress_callback:
                await progress_callback("completed", 100)

            return {
                "type": "code_fix",
                "status": "ready",
                "stage": "completed",
                "progress": 100,
                "diff": "--- a/src/validation.py\n+++ b/src/validation.py\n@@ -10,7 +10,12 @@\n def validate_email(email: str) -> bool:\n-    return '@' in email\n+    if not email or not isinstance(email, str):\n+        return False\n+    if '@' not in email:\n+        return False\n+    local, domain = email.rsplit('@', 1)\n+    return len(local) > 0 and '.' in domain",
                "message": "Added robust email validation with error handling.",
                "files_changed": [file_path or "src/validation.py"],
            }
        # Generate task_id if not provided (for backwards compatibility)
        if not task_id:
            task_id = f"pr{pr_id}_comment{comment_id}"
        
        # Report progress: creating clean workspace
        if progress_callback:
            await progress_callback("switching_branch", 10)
        
        # Get the PR branch name from Bitbucket and create clean workspace
        # CRITICAL: Always use a fresh clone to avoid modifying the user's local project
        workspace_error = None
        repo_path = None
        try:
            # Use per-user BitbucketSyncService if user is available
            bitbucket = BitbucketSyncService(user=self.user, db=self.db)
            pr_details = await bitbucket.get_pr_details(repo_slug, pr_id)
            pr_branch = pr_details.get("source_branch", "")
            
            if pr_branch:
                # Create clean task workspace for isolated changes
                # IMPORTANT: require_fresh_clone=True ensures we NEVER modify the user's local project
                repo_path = await self._ensure_repo_synced(
                    repo_slug, pr_branch, task_id, require_fresh_clone=True
                )
                logger.info(f"Created clean workspace at {repo_path} for branch {pr_branch}")
            else:
                raise Exception("Could not determine PR branch - branch info not found in PR details")
        except Exception as e:
            workspace_error = str(e)
            logger.error(f"Failed to create clean workspace: {e}")
            # DO NOT fall back to user's local repo - this would modify their project!
        
        # Validate that the workspace was created successfully
        if repo_path is None or not repo_path.exists():
            error_msg = "Failed to create clean workspace for agent"
            
            # Include the original workspace error if available
            if workspace_error:
                error_msg += f": {workspace_error}"
            
            if self.user:
                error_msg += (
                    "\n\nTo fix this:\n"
                    "1. Go to Settings and ensure your Bitbucket account is connected\n"
                    "2. Check that you have access to the repository\n"
                    "3. Verify the Bitbucket OAuth permissions include repository read access"
                )
            else:
                error_msg += (
                    "\n\nTo fix this:\n"
                    "1. Set BITBUCKET_USERNAME and BITBUCKET_APP_PASSWORD in .env, or\n"
                    "2. Set GIT_SSH_KEY_PATH to a valid SSH key for Bitbucket"
                )
            
            logger.error(error_msg)
            
            if progress_callback:
                await progress_callback("completed", 100)
            
            return {
                "type": "code_fix",
                "status": "error",
                "stage": "completed",
                "progress": 100,
                "error": error_msg,
                "repo_path": str(repo_path),
                "file_path": file_path,
                "message": f"Agent failed: {error_msg}",
            }
        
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
        
        # Call cursor-agent to make the changes with streaming output
        try:
            agent_output = await self._call_cursor_agent_for_fix(
                prompt=prompt,
                repo_path=repo_path,
                progress_callback=progress_callback,
                log_callback=log_callback,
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
        log_callback: Optional[Callable] = None,
    ) -> str:
        """
        Call cursor-agent CLI to make code changes with PTY-based real-time streaming.
        
        Uses a pseudo-terminal (PTY) to force line-buffered output from cursor-agent,
        enabling real-time streaming of output to the UI.
        
        Uses headless mode with --print and --workspace pointed to the repo.
        The agent has full access to make edits.
        
        Args:
            prompt: The prompt to send to cursor-agent
            repo_path: Path to the repository workspace
            progress_callback: Optional callback for progress updates
            log_callback: Optional callback for streaming log lines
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
        
        # Send initial status to UI
        if log_callback:
            await log_callback("Starting cursor-agent...", "stdout")
            await log_callback(f"Workspace: {repo_path.name}", "stdout")
        
        # Create PTY master/slave pair for real-time line-buffered output
        master_fd, slave_fd = pty.openpty()
        
        try:
            if log_callback:
                await log_callback("Agent is analyzing the code and generating fix...", "stdout")
            
            # Collected output lines
            output_lines = []
            process_complete = asyncio.Event()
            return_code = [None]  # Use list to allow modification in nested function
            last_output_time = [asyncio.get_event_loop().time()]  # Track last output for heartbeat
            heartbeat_count = [0]  # Track heartbeat count for varied messages
            
            def read_pty_sync():
                """Synchronous PTY reader that runs in a thread."""
                buffer = ""
                while True:
                    try:
                        # Check if there's data to read with a short timeout
                        ready, _, _ = select.select([master_fd], [], [], 0.1)
                        if ready:
                            try:
                                data = os.read(master_fd, 4096)
                                if not data:
                                    break
                                buffer += data.decode('utf-8', errors='replace')
                                
                                # Process complete lines
                                while '\n' in buffer:
                                    line, buffer = buffer.split('\n', 1)
                                    line = line.rstrip('\r')
                                    if line:
                                        output_lines.append(line)
                                        yield line
                            except OSError:
                                # PTY closed
                                break
                    except ValueError:
                        # Invalid file descriptor (closed)
                        break
                
                # Don't forget any remaining buffer content
                if buffer.strip():
                    output_lines.append(buffer.strip())
                    yield buffer.strip()
            
            async def stream_output():
                """Stream PTY output to log_callback asynchronously."""
                loop = asyncio.get_event_loop()
                
                def blocking_read():
                    """Blocking read that yields lines."""
                    lines = []
                    for line in read_pty_sync():
                        lines.append(line)
                    return lines
                
                # Run the blocking read in chunks with periodic callbacks
                buffer = ""
                while not process_complete.is_set():
                    try:
                        # Check for data with a short timeout
                        ready, _, _ = await loop.run_in_executor(
                            None, lambda: select.select([master_fd], [], [], 0.1)
                        )
                        if ready:
                            try:
                                data = await loop.run_in_executor(
                                    None, lambda: os.read(master_fd, 4096)
                                )
                                if not data:
                                    break
                                buffer += data.decode('utf-8', errors='replace')
                                
                                # Process complete lines
                                while '\n' in buffer:
                                    line, buffer = buffer.split('\n', 1)
                                    line = line.rstrip('\r')
                                    if line:
                                        output_lines.append(line)
                                        last_output_time[0] = loop.time()  # Update last output time
                                        if log_callback:
                                            try:
                                                await log_callback(line, "stdout")
                                            except Exception as e:
                                                logger.warning(f"Log callback error: {e}")
                            except OSError:
                                break
                    except (ValueError, OSError):
                        break
                
                # Flush remaining buffer
                if buffer.strip():
                    output_lines.append(buffer.strip())
                    last_output_time[0] = loop.time()
                    if log_callback:
                        try:
                            await log_callback(buffer.strip(), "stdout")
                        except Exception as e:
                            logger.warning(f"Log callback error: {e}")
            
            async def send_heartbeats():
                """Send periodic heartbeat messages when no output activity."""
                heartbeat_messages = [
                    "Agent is working...",
                    "Still processing...",
                    "Analyzing code...",
                    "Generating changes...",
                    "Working on the fix...",
                    "Agent is thinking...",
                ]
                
                loop = asyncio.get_event_loop()
                heartbeat_interval = 5.0  # Send heartbeat every 5 seconds of inactivity
                
                while not process_complete.is_set():
                    await asyncio.sleep(1.0)  # Check every second
                    
                    if process_complete.is_set():
                        break
                    
                    # Only send heartbeat if no output for a while
                    time_since_output = loop.time() - last_output_time[0]
                    if time_since_output >= heartbeat_interval and log_callback:
                        msg = heartbeat_messages[heartbeat_count[0] % len(heartbeat_messages)]
                        heartbeat_count[0] += 1
                        try:
                            await log_callback(f"[{msg}]", "stdout")
                            # Reset the timer so we wait another interval
                            last_output_time[0] = loop.time()
                        except Exception as e:
                            logger.warning(f"Heartbeat callback error: {e}")
            
            async def run_process():
                """Run the subprocess with PTY."""
                nonlocal return_code
                try:
                    # CRITICAL: Start process with cwd set to repo_path to ensure
                    # all git operations happen in the isolated workspace, not the
                    # server's working directory (which could be the user's project!)
                    process = await asyncio.create_subprocess_exec(
                        *cmd,
                        stdin=slave_fd,
                        stdout=slave_fd,
                        stderr=slave_fd,
                        cwd=str(repo_path),  # IMPORTANT: Run in the workspace directory
                    )
                    
                    # Close slave in parent - child has it now
                    os.close(slave_fd)
                    
                    # Wait for process
                    await process.wait()
                    return_code[0] = process.returncode
                finally:
                    process_complete.set()
            
            # Run process, stream output, and heartbeats concurrently with timeout
            try:
                await asyncio.wait_for(
                    asyncio.gather(
                        run_process(),
                        stream_output(),
                        send_heartbeats(),
                    ),
                    timeout=180  # 3 minute timeout for code changes
                )
            except asyncio.TimeoutError:
                if log_callback:
                    await log_callback("ERROR: cursor-agent timed out after 180 seconds", "stderr")
                logger.error("cursor-agent timed out after 180 seconds")
                raise Exception("cursor-agent timed out - the fix may be too complex")
            
            if progress_callback:
                await progress_callback("generating_fix", 80)
            
            if return_code[0] is not None and return_code[0] != 0:
                error_output = "\n".join(output_lines[-10:])  # Last 10 lines for error context
                logger.error(f"cursor-agent failed with code {return_code[0]}: {error_output}")
                if log_callback:
                    await log_callback(f"ERROR: cursor-agent failed with exit code {return_code[0]}", "stderr")
                raise Exception(f"cursor-agent failed: {error_output}")
            
            result = "\n".join(output_lines)
            logger.info(f"cursor-agent completed. Output length: {len(result)} chars")
            
            if log_callback:
                await log_callback(f"Agent completed successfully ({len(result)} chars output)", "stdout")
            
            return result
            
        except asyncio.TimeoutError:
            logger.error("cursor-agent timed out after 180 seconds")
            raise Exception("cursor-agent timed out - the fix may be too complex")
        finally:
            # Ensure master_fd is closed
            try:
                os.close(master_fd)
            except OSError:
                pass
            # Try to close slave_fd if it wasn't closed yet
            try:
                os.close(slave_fd)
            except OSError:
                pass
    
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
        from settings import is_demo_mode

        # Demo mode: return mock response
        if is_demo_mode():
            if progress_callback:
                await progress_callback("processing", 50)
            import asyncio
            await asyncio.sleep(1.5)  # Simulate processing
            if progress_callback:
                await progress_callback("completed", 100)

            return {
                "type": "rejection",
                "status": "ready",
                "draft_message": "Thanks for the suggestion! However, this pattern is intentional for backwards compatibility with our legacy API. The simpler validation is sufficient for our use case and adding complexity here would make it harder to maintain. Let me know if you have concerns about specific edge cases.",
            }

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
        task_id: Optional[str] = None,
        cleanup_on_success: bool = True,
        branch: Optional[str] = None,
    ) -> dict:
        """
        Commit and push the approved changes from a task workspace.
        
        Uses the clean task workspace created during fix_code() to commit
        and push changes, then optionally cleans up the workspace.
        
        Args:
            repo_slug: Repository slug
            pr_id: Pull request ID
            comment_id: Comment ID
            proposed_changes: Dict with proposed changes info
            commit_message: Optional commit message
            task_id: Task ID for the workspace (if not provided, uses stored workspace)
            cleanup_on_success: If True, cleanup the task workspace after successful push
            branch: Optional branch name fallback (e.g., from task.pr_branch)
            
        Returns:
            Dict with commit hash and status
        """
        # Generate task_id if not provided (for backwards compatibility)
        if not task_id:
            task_id = f"pr{pr_id}_comment{comment_id}"
        
        # Generate commit message if not provided
        if not commit_message:
            commit_message = f"Address PR #{pr_id} comment #{comment_id}"
        
        if self.user and self.db:
            # Per-user workspace mode - use task workspace
            try:
                from services.workspace_manager import (
                    commit_task_changes,
                    push_task_changes,
                    cleanup_task_workspace,
                    get_task_workspace_path,
                )
                
                user_id = str(self.user.id)
                task_workspace_path = get_task_workspace_path(user_id, task_id, repo_slug)
                
                # Get current branch from the task workspace
                resolved_branch = await self._get_current_branch(task_workspace_path)
                if not resolved_branch:
                    # Try to get from stored workspace info
                    if self._current_task_workspace and self._current_task_workspace.get("branch"):
                        resolved_branch = self._current_task_workspace["branch"]
                    elif branch:
                        # Use the branch parameter passed from task.pr_branch
                        resolved_branch = branch
                        logger.info(f"Using provided branch fallback: {resolved_branch}")
                    else:
                        return {"error": "Could not determine branch for push"}
                
                # Commit changes in task workspace
                commit_hash = await commit_task_changes(
                    self.db, self.user, repo_slug, task_id, commit_message
                )
                
                # Push changes from task workspace
                await push_task_changes(self.db, self.user, repo_slug, task_id, resolved_branch)
                
                # Cleanup the task workspace after successful push
                if cleanup_on_success:
                    await cleanup_task_workspace(user_id, task_id, repo_slug)
                    logger.info(f"Cleaned up task workspace for task {task_id}")
                
                # Clear stored workspace info
                self._current_task_workspace = None
                
                return {
                    "success": True,
                    "commit_hash": commit_hash,
                    "branch": resolved_branch,
                    "message": f"Committed and pushed: {commit_hash}",
                }
            except Exception as e:
                logger.error(f"Failed to commit and push from task workspace: {e}", exc_info=True)
                return {"error": str(e)}
        else:
            # Legacy mode - use direct git commands
            repo_path = self._get_repo_path(repo_slug)
            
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
    
    async def cleanup_task(
        self,
        repo_slug: str,
        task_id: str,
    ) -> bool:
        """
        Clean up a task workspace without committing (e.g., when task is rejected).
        
        Args:
            repo_slug: Repository slug
            task_id: Task ID for the workspace to cleanup
            
        Returns:
            True if cleanup was successful
        """
        if self.user:
            try:
                from services.workspace_manager import cleanup_task_workspace
                
                user_id = str(self.user.id)
                await cleanup_task_workspace(user_id, task_id, repo_slug)
                logger.info(f"Cleaned up task workspace for rejected task {task_id}")
                
                # Clear stored workspace info if it matches
                if (self._current_task_workspace and 
                    self._current_task_workspace.get("task_id") == task_id):
                    self._current_task_workspace = None
                
                return True
            except Exception as e:
                logger.warning(f"Failed to cleanup task workspace: {e}")
                return False
        return True  # No cleanup needed for legacy mode
    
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
        
        # Use per-user BitbucketSyncService if user is available
        bitbucket = BitbucketSyncService(user=self.user, db=self.db)
        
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
    
    async def sync_with_main(
        self,
        repo_slug: str,
        pr_id: int,
        progress_callback: Optional[Callable] = None,
        log_callback: Optional[Callable] = None,
    ) -> dict:
        """
        Sync a PR branch with main/destination branch using cursor-agent.

        Creates a clean workspace, uses cursor-agent to perform the rebase,
        handles any conflicts intelligently, and pushes the result.

        Args:
            repo_slug: Repository slug
            pr_id: Pull request ID
            progress_callback: Optional async callback(stage: str, percent: int) for progress updates
            log_callback: Optional async callback(line: str, stream_type: str) for streaming agent logs

        Returns:
            Dict with sync result including success status and any error messages
        """
        from settings import is_demo_mode

        # Demo mode: return mock success
        if is_demo_mode():
            if progress_callback:
                await progress_callback("completed", 100)
            return {
                "success": True,
                "message": "Branch synced successfully",
            }

        # Generate a unique task_id for this sync operation
        import uuid
        task_id = f"sync_main_pr{pr_id}_{uuid.uuid4().hex[:8]}"

        # Report progress: starting
        if progress_callback:
            await progress_callback("starting", 5)
        
        # Get the PR branch and destination info from Bitbucket
        try:
            bitbucket = BitbucketSyncService(user=self.user, db=self.db)
            pr_details = await bitbucket.get_pr_details(repo_slug, pr_id)
            
            if not pr_details:
                return {
                    "success": False,
                    "error": "PR not found",
                    "message": "Could not find the pull request",
                }
            
            source_branch = pr_details.get("source_branch", "")
            destination_branch = pr_details.get("destination_branch", "main")
            
            if not source_branch:
                return {
                    "success": False,
                    "error": "Branch info not found",
                    "message": "Could not determine the PR source branch",
                }
            
            if log_callback:
                await log_callback(f"Syncing {source_branch} with {destination_branch}...", "stdout")
            
        except Exception as e:
            logger.error(f"Failed to get PR details: {e}")
            return {
                "success": False,
                "error": str(e),
                "message": "Failed to get PR details from Bitbucket",
            }
        
        # Report progress: creating workspace
        if progress_callback:
            await progress_callback("creating_workspace", 10)
        
        # Create clean task workspace
        # CRITICAL: Always use require_fresh_clone=True for sync operations
        # to prevent modifying the user's local project directory
        repo_path = None
        try:
            repo_path = await self._ensure_repo_synced(
                repo_slug, source_branch, task_id, require_fresh_clone=True
            )
            logger.info(f"Created clean workspace at {repo_path} for sync operation")
            
            if log_callback:
                await log_callback(f"Created clean workspace for {repo_slug}", "stdout")
                
        except Exception as e:
            logger.error(f"Failed to create workspace for sync: {e}")
            return {
                "success": False,
                "error": str(e),
                "message": "Failed to create clean workspace for sync operation",
            }
        
        # Report progress: running agent
        if progress_callback:
            await progress_callback("syncing", 20)
        
        # Build the prompt for cursor-agent to perform the rebase
        prompt = self._build_sync_main_prompt(
            repo_slug=repo_slug,
            pr_id=pr_id,
            source_branch=source_branch,
            destination_branch=destination_branch,
        )
        
        try:
            if log_callback:
                await log_callback("Starting cursor-agent for sync operation...", "stdout")
            
            # Call cursor-agent to perform the rebase
            agent_output = await self._call_cursor_agent_for_fix(
                prompt=prompt,
                repo_path=repo_path,
                progress_callback=progress_callback,
                log_callback=log_callback,
            )
            
            # Report progress: pushing
            if progress_callback:
                await progress_callback("pushing", 80)
            
            if log_callback:
                await log_callback("Pushing synced branch to remote...", "stdout")
            
            # Push the changes using force-with-lease to handle rebased history
            if self.user and self.db:
                from services.workspace_manager import (
                    get_task_workspace_path,
                    cleanup_task_workspace,
                    run_git_command,
                    get_valid_access_token,
                    BITBUCKET_WORKSPACE,
                    _use_ssh_for_clone,
                    _get_ssh_clone_url,
                    _get_clone_credentials,
                )
                
                user_id = str(self.user.id)
                task_workspace_path = get_task_workspace_path(user_id, task_id, repo_slug)
                
                # Update remote URL with credentials
                if _use_ssh_for_clone():
                    remote_url = _get_ssh_clone_url(repo_slug)
                else:
                    from services.bitbucket_auth import get_valid_access_token
                    access_token = await get_valid_access_token(self.db, self.user)
                    
                    if access_token:
                        remote_url = f"https://x-token-auth:{access_token}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
                    else:
                        legacy_creds = _get_clone_credentials()
                        if legacy_creds:
                            from urllib.parse import quote
                            username, password = legacy_creds
                            remote_url = f"https://{quote(username, safe='')}:{quote(password, safe='')}@bitbucket.org/{BITBUCKET_WORKSPACE}/{repo_slug}.git"
                        else:
                            raise Exception("Bitbucket credentials not configured")
                
                await run_git_command(
                    ["git", "remote", "set-url", "origin", remote_url],
                    task_workspace_path
                )
                
                # Force push with lease (safe force push for rebased branch)
                stdout, stderr, returncode = await run_git_command(
                    ["git", "push", "--force-with-lease", "origin", source_branch],
                    task_workspace_path
                )
                
                if returncode != 0:
                    # If force-with-lease fails, the remote changed
                    logger.error(f"Push failed: {stderr}")
                    return {
                        "success": False,
                        "error": f"Push failed: {stderr}",
                        "message": "Failed to push synced branch. The remote branch may have changed.",
                    }
                
                # Get the new commit hash
                stdout, _, _ = await run_git_command(
                    ["git", "rev-parse", "--short", "HEAD"],
                    task_workspace_path
                )
                new_commit_hash = stdout.strip()
                
                # Cleanup the task workspace
                await cleanup_task_workspace(user_id, task_id, repo_slug)
                logger.info(f"Cleaned up sync workspace for task {task_id}")
                
                if log_callback:
                    await log_callback(f"Successfully synced! New HEAD: {new_commit_hash}", "stdout")
                
                # Report progress: completed
                if progress_callback:
                    await progress_callback("completed", 100)
                
                return {
                    "success": True,
                    "message": f"Successfully synced {source_branch} with {destination_branch}",
                    "new_commit_hash": new_commit_hash,
                    "agent_output": agent_output,
                }
            else:
                # Legacy mode - repo_path is already the task workspace (fresh clone)
                success, output = await self._run_git_command(
                    repo_path, "push", "--force-with-lease", "origin", source_branch
                )
                
                if not success:
                    # Cleanup the task workspace on failure
                    await self._cleanup_legacy_task_workspace(task_id, repo_slug)
                    return {
                        "success": False,
                        "error": output,
                        "message": "Failed to push synced branch",
                    }
                
                success, commit_hash = await self._run_git_command(
                    repo_path, "rev-parse", "--short", "HEAD"
                )
                
                # Cleanup the task workspace after successful push
                await self._cleanup_legacy_task_workspace(task_id, repo_slug)
                logger.info(f"Cleaned up legacy sync workspace for task {task_id}")
                
                if log_callback:
                    await log_callback(f"Successfully synced! New HEAD: {commit_hash.strip() if success else 'unknown'}", "stdout")
                
                if progress_callback:
                    await progress_callback("completed", 100)
                
                return {
                    "success": True,
                    "message": f"Successfully synced {source_branch} with {destination_branch}",
                    "new_commit_hash": commit_hash.strip() if success else None,
                    "agent_output": agent_output,
                }
                
        except Exception as e:
            logger.error(f"Sync with main failed: {e}", exc_info=True)
            
            # Cleanup workspace on failure
            if self.user and repo_path:
                try:
                    from services.workspace_manager import cleanup_task_workspace
                    await cleanup_task_workspace(str(self.user.id), task_id, repo_slug)
                except Exception as cleanup_error:
                    logger.warning(f"Failed to cleanup sync workspace: {cleanup_error}")
            else:
                # Legacy mode - cleanup the task workspace
                try:
                    await self._cleanup_legacy_task_workspace(task_id, repo_slug)
                except Exception as cleanup_error:
                    logger.warning(f"Failed to cleanup legacy sync workspace: {cleanup_error}")
            
            if progress_callback:
                await progress_callback("completed", 100)
            
            return {
                "success": False,
                "error": str(e),
                "message": f"Sync with main failed: {str(e)}",
            }
    
    def _build_sync_main_prompt(
        self,
        repo_slug: str,
        pr_id: int,
        source_branch: str,
        destination_branch: str,
    ) -> str:
        """Build the prompt for cursor-agent to sync a branch with main."""
        return f"""You need to sync a PR branch with its destination branch by rebasing.

Repository: {repo_slug}
PR ID: {pr_id}
Source Branch: {source_branch}
Destination Branch: {destination_branch}

Instructions:
1. First, fetch the latest changes from origin:
   git fetch origin

2. Rebase the current branch onto the destination branch:
   git rebase origin/{destination_branch}

3. If there are any merge conflicts:
   - Analyze the conflicts carefully
   - Resolve them by keeping the appropriate changes
   - Use `git add <file>` to mark conflicts as resolved
   - Use `git rebase --continue` to continue the rebase

4. If the rebase succeeds without conflicts, the branch is ready to be pushed.

5. Do NOT commit anything new - just complete the rebase.
6. Do NOT push - the system will handle that after you complete the rebase.

Focus on completing the rebase cleanly. If conflicts are too complex to resolve automatically, explain what the conflicts are."""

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
        # Use per-user BitbucketSyncService if user is available
        bitbucket = BitbucketSyncService(user=self.user, db=self.db)
        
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
