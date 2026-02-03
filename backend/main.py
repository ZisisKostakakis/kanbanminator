"""
PR Kanban - FastAPI Backend

A Kanban board for managing PR review comments with AI-assisted code changes.
"""

import asyncio
import json
import os
from contextlib import asynccontextmanager
from typing import Optional
from urllib.parse import urlencode

from fastapi import FastAPI, Depends, HTTPException, BackgroundTasks, WebSocket, WebSocketDisconnect, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse
from sqlalchemy.orm import Session

from database import get_db, init_db
from models import Task, TaskStatus as ModelTaskStatus, ActionType as ModelActionType, User, QuickReply
from schemas import (
    TaskResponse, 
    TasksByColumn, 
    AcceptRequest, 
    RejectRequest, 
    ApproveRequest,
    EditProposedChanges,
    TaskStatus,
    UserResponse,
    UserUpdate,
    QuickReplyCreate,
    QuickReplyUpdate,
    QuickReplyResponse,
)
from services.bitbucket_sync import BitbucketSyncService, api_stats, response_cache, REPOSITORIES, PR_AUTHOR_FILTER
from services.agent_trigger import AgentTrigger
from scheduler import sync_scheduler, init_scheduler, restart_scheduler
from auth import (
    get_current_user,
    get_current_user_optional,
    create_access_token,
    get_google_oauth_client,
    get_google_user_info,
    get_or_create_user,
    EmailNotAllowedError,
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
)


# WebSocket connections for real-time updates
connected_clients: list[WebSocket] = []

# Cached sync results - populated by sync_bitbucket_comments, used by /api/pr-metadata and /api/builds
# This avoids making duplicate API calls when the frontend requests metadata after sync
_cached_sync_results: dict = {
    "all_prs": [],
    "chains": {},
    "builds_by_pr": {},
    "last_sync": None,
}


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Initialize database and scheduler on startup."""
    init_db()
    # Set up scheduler with sync callback
    sync_scheduler.set_sync_callback(sync_bitbucket_comments)
    await init_scheduler()
    yield
    # Cleanup on shutdown
    await sync_scheduler.stop()


app = FastAPI(
    title="Kanbanminator",
    description="Kanban board for managing PR review comments with AI-assisted code changes",
    version="0.1.0",
    lifespan=lifespan,
)

# CORS for frontend
app.add_middleware(
    CORSMiddleware,
    allow_origins=["http://localhost:5173", "http://localhost:3000"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Broadcast updates to all connected WebSocket clients
async def broadcast_update(event_type: str, data: dict):
    """Send update to all connected WebSocket clients."""
    message = json.dumps({"type": event_type, "data": data})
    for client in connected_clients:
        try:
            await client.send_text(message)
        except:
            pass


# ============== WEBSOCKET ==============


@app.websocket("/ws")
async def websocket_endpoint(websocket: WebSocket):
    """WebSocket endpoint for real-time task updates."""
    await websocket.accept()
    connected_clients.append(websocket)
    try:
        while True:
            # Keep connection alive, handle any incoming messages
            data = await websocket.receive_text()
            # Could handle client messages here if needed
    except WebSocketDisconnect:
        connected_clients.remove(websocket)


# ============== AUTH ENDPOINTS ==============


FRONTEND_URL = os.getenv("FRONTEND_URL", "http://localhost:5173")


@app.get("/api/auth/login")
async def auth_login():
    """
    Redirect to Google OAuth login.
    Returns the Google OAuth authorization URL.
    """
    if not GOOGLE_CLIENT_ID or not GOOGLE_CLIENT_SECRET:
        raise HTTPException(
            status_code=500,
            detail="Google OAuth not configured. Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET."
        )
    
    oauth_client = get_google_oauth_client()
    authorization_url, state = oauth_client.create_authorization_url(
        "https://accounts.google.com/o/oauth2/v2/auth",
        scope="openid email profile",
        access_type="offline",
    )
    
    return RedirectResponse(url=authorization_url)


@app.get("/api/auth/callback")
async def auth_callback(
    code: str = Query(...),
    db: Session = Depends(get_db),
):
    """
    Handle Google OAuth callback.
    Creates or updates user and returns JWT token via redirect.
    """
    try:
        oauth_client = get_google_oauth_client()
        
        # Exchange code for tokens
        token = await oauth_client.fetch_token(
            "https://oauth2.googleapis.com/token",
            code=code,
        )
        
        # Get user info from Google
        access_token = token["access_token"]
        google_user_info = await get_google_user_info(access_token)
        
        # Create or update user (will raise EmailNotAllowedError if not allowed)
        user, is_new = get_or_create_user(db, google_user_info)
        
        # Create JWT token
        jwt_token = create_access_token(user.id, user.email)
        
        # Redirect to frontend with token
        redirect_url = f"{FRONTEND_URL}/auth/callback?token={jwt_token}"
        return RedirectResponse(url=redirect_url)
    
    except EmailNotAllowedError as e:
        import logging
        logging.warning(f"Unauthorized login attempt: {e}")
        from urllib.parse import quote
        error_url = f"{FRONTEND_URL}/auth/callback?error={quote('Your email is not authorized to access this application. Contact an administrator.')}"
        return RedirectResponse(url=error_url)
        
    except Exception as e:
        import logging
        logging.error(f"OAuth callback error: {e}", exc_info=True)
        from urllib.parse import quote
        error_url = f"{FRONTEND_URL}/auth/callback?error={quote(str(e))}"
        return RedirectResponse(url=error_url)


@app.get("/api/auth/me", response_model=UserResponse)
async def get_current_user_info(
    current_user: User = Depends(get_current_user),
):
    """Get the current authenticated user's info."""
    return current_user.to_dict()


@app.put("/api/auth/me", response_model=UserResponse)
async def update_current_user(
    request: UserUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Update the current user's settings."""
    if request.bitbucket_author_filter is not None:
        current_user.bitbucket_author_filter = request.bitbucket_author_filter
    
    db.commit()
    db.refresh(current_user)
    return current_user.to_dict()


@app.post("/api/auth/logout")
async def auth_logout():
    """
    Logout endpoint. 
    Since we use stateless JWT, just return success.
    Client should delete the token.
    """
    return {"success": True, "message": "Logged out successfully"}


# ============== QUICK REPLY ENDPOINTS ==============


@app.get("/api/quick-replies", response_model=list[QuickReplyResponse])
async def get_quick_replies(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Get all quick replies for the current user."""
    replies = db.query(QuickReply).filter(
        QuickReply.user_id == current_user.id
    ).order_by(QuickReply.order).all()
    return [r.to_dict() for r in replies]


@app.post("/api/quick-replies", response_model=QuickReplyResponse)
async def create_quick_reply(
    request: QuickReplyCreate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Create a new quick reply."""
    if request.action not in ["reply_only", "reply_and_resolve"]:
        raise HTTPException(status_code=400, detail="Invalid action. Must be 'reply_only' or 'reply_and_resolve'")
    
    quick_reply = QuickReply(
        user_id=current_user.id,
        label=request.label,
        message=request.message,
        action=request.action,
        order=request.order,
    )
    db.add(quick_reply)
    db.commit()
    db.refresh(quick_reply)
    return quick_reply.to_dict()


@app.put("/api/quick-replies/{reply_id}", response_model=QuickReplyResponse)
async def update_quick_reply(
    reply_id: str,
    request: QuickReplyUpdate,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Update a quick reply."""
    quick_reply = db.query(QuickReply).filter(
        QuickReply.id == reply_id,
        QuickReply.user_id == current_user.id,
    ).first()
    
    if not quick_reply:
        raise HTTPException(status_code=404, detail="Quick reply not found")
    
    if request.label is not None:
        quick_reply.label = request.label
    if request.message is not None:
        quick_reply.message = request.message
    if request.action is not None:
        if request.action not in ["reply_only", "reply_and_resolve"]:
            raise HTTPException(status_code=400, detail="Invalid action")
        quick_reply.action = request.action
    if request.order is not None:
        quick_reply.order = request.order
    
    db.commit()
    db.refresh(quick_reply)
    return quick_reply.to_dict()


@app.delete("/api/quick-replies/{reply_id}")
async def delete_quick_reply(
    reply_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Delete a quick reply."""
    quick_reply = db.query(QuickReply).filter(
        QuickReply.id == reply_id,
        QuickReply.user_id == current_user.id,
    ).first()
    
    if not quick_reply:
        raise HTTPException(status_code=404, detail="Quick reply not found")
    
    db.delete(quick_reply)
    db.commit()
    return {"success": True, "message": "Quick reply deleted"}


@app.post("/api/tasks/{task_id}/quick-reply/{reply_id}")
async def apply_quick_reply(
    task_id: str,
    reply_id: str,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Apply a quick reply to a task."""
    # Get the quick reply
    quick_reply = db.query(QuickReply).filter(
        QuickReply.id == reply_id,
        QuickReply.user_id == current_user.id,
    ).first()
    
    if not quick_reply:
        raise HTTPException(status_code=404, detail="Quick reply not found")
    
    # Get the task
    task = db.query(Task).filter(Task.id == task_id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    # Apply the quick reply in background
    background_tasks.add_task(
        process_quick_reply,
        task_id,
        quick_reply.message,
        quick_reply.action,
    )
    
    # Update task status based on action
    if quick_reply.action == "reply_and_resolve":
        task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="quick_reply_resolve")
    
    db.commit()
    await broadcast_update("task_updated", task.to_dict())
    
    return {"success": True, "message": f"Quick reply '{quick_reply.label}' applied"}


# ============== UNDO ENDPOINT ==============


@app.post("/api/tasks/{task_id}/undo", response_model=TaskResponse)
async def undo_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Undo the last state change for a task.
    Uses state_history to revert to the previous state.
    """
    task = db.query(Task).filter(Task.id == task_id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    history = task.state_history or []
    if len(history) < 1:
        raise HTTPException(status_code=400, detail="No state history to undo")
    
    # Get the last state change
    last_change = history[-1]
    previous_state = last_change.get("from_state")
    
    if not previous_state:
        raise HTTPException(status_code=400, detail="Cannot undo: no previous state")
    
    # Don't allow undoing certain states
    if task.status == ModelTaskStatus.DONE.value:
        raise HTTPException(status_code=400, detail="Cannot undo completed tasks")
    
    # Remove the last history entry and revert state
    new_history = history[:-1]
    task.state_history = new_history
    task.status = previous_state
    
    # Clear proposed changes if going back from review
    if previous_state == ModelTaskStatus.TODO.value:
        task.proposed_changes = None
        task.action_type = None
    
    db.commit()
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


# ============== TASK ENDPOINTS ==============


@app.get("/api/tasks", response_model=TasksByColumn)
async def get_tasks(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Get all tasks for the current user, organized by column/status."""
    tasks = db.query(Task).filter(
        Task.user_id == current_user.id,
        Task.status != ModelTaskStatus.ARCHIVED.value,
        Task.comment_resolved != True  # Exclude resolved comments
    ).all()
    
    result = {
        "comments": [],
        "todo": [],
        "in_progress": [],
        "review": [],
        "done": [],
    }
    
    for task in tasks:
        task_dict = task.to_dict()
        if task.status in result:
            result[task.status].append(task_dict)
    
    return result


@app.get("/api/tasks/{task_id}", response_model=TaskResponse)
async def get_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Get a specific task by ID."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    return task.to_dict()


@app.post("/api/tasks/{task_id}/accept", response_model=TaskResponse)
async def accept_task(
    task_id: str, 
    request: AcceptRequest,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Accept a comment and trigger AI agent to apply fix.
    Moves task from Todo to In Progress.
    """
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if task.status != ModelTaskStatus.TODO.value:
        raise HTTPException(status_code=400, detail="Task must be in Todo status")
    
    # Update task status with history tracking
    task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="accept")
    task.action_type = ModelActionType.ACCEPT.value
    db.commit()
    
    # Trigger AI agent in background
    background_tasks.add_task(
        process_accept_task,
        task_id,
        request.custom_instructions
    )
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


@app.post("/api/tasks/{task_id}/reject", response_model=TaskResponse)
async def reject_task(
    task_id: str,
    request: RejectRequest,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Reject a comment and trigger AI agent to draft rejection response.
    Moves task from Todo to In Progress.
    """
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if task.status != ModelTaskStatus.TODO.value:
        raise HTTPException(status_code=400, detail="Task must be in Todo status")
    
    # Update task status with history tracking
    task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="reject")
    task.action_type = ModelActionType.REJECT.value
    db.commit()
    
    # Trigger AI agent in background
    background_tasks.add_task(
        process_reject_task,
        task_id,
        request.reason
    )
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


@app.post("/api/tasks/{task_id}/approve", response_model=TaskResponse)
async def approve_task(
    task_id: str,
    request: ApproveRequest,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Approve proposed changes: commit, push, and resolve the comment.
    Moves task from Review to Done.
    """
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if task.status != ModelTaskStatus.REVIEW.value:
        raise HTTPException(status_code=400, detail="Task must be in Review status")
    
    # Trigger commit/push/resolve in background
    background_tasks.add_task(
        process_approve_task,
        task_id,
        request.commit_message
    )
    
    return task.to_dict()


@app.post("/api/tasks/{task_id}/send-back", response_model=TaskResponse)
async def send_back_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Send a task back to Todo if proposed changes are not satisfactory."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if task.status != ModelTaskStatus.REVIEW.value:
        raise HTTPException(status_code=400, detail="Task must be in Review status")
    
    task.record_state_change(ModelTaskStatus.TODO.value, trigger="send_back")
    task.action_type = None
    task.proposed_changes = None
    db.commit()
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


@app.post("/api/tasks/{task_id}/move-to-comments", response_model=TaskResponse)
async def move_to_comments(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Move a task to the Comments column (for reply-only comments without resolve button)."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if task.status not in [ModelTaskStatus.TODO.value, ModelTaskStatus.COMMENTS.value]:
        raise HTTPException(status_code=400, detail="Task must be in Todo or Comments status")
    
    task.record_state_change(ModelTaskStatus.COMMENTS.value, trigger="move_to_comments")
    db.commit()
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


@app.post("/api/tasks/{task_id}/move-to-todo", response_model=TaskResponse)
async def move_to_todo(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Move a task from Comments back to Todo column."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if task.status != ModelTaskStatus.COMMENTS.value:
        raise HTTPException(status_code=400, detail="Task must be in Comments status")
    
    task.record_state_change(ModelTaskStatus.TODO.value, trigger="move_to_todo")
    db.commit()
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


@app.put("/api/tasks/{task_id}/edit", response_model=TaskResponse)
async def edit_proposed_changes(
    task_id: str,
    request: EditProposedChanges,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Edit the proposed changes before approving."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if task.status != ModelTaskStatus.REVIEW.value:
        raise HTTPException(status_code=400, detail="Task must be in Review status")
    
    task.proposed_changes = request.proposed_changes
    db.commit()
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


@app.get("/api/tasks/{task_id}/diff")
async def get_task_diff(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Get the proposed diff for a task."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    return {
        "task_id": task_id,
        "proposed_changes": task.proposed_changes,
        "action_type": task.action_type,
    }


@app.delete("/api/tasks/{task_id}")
async def archive_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Archive a task (soft delete)."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    task.record_state_change(ModelTaskStatus.ARCHIVED.value, trigger="user_archive")
    db.commit()
    
    await broadcast_update("task_archived", {"id": task_id})
    return {"success": True, "message": f"Task {task_id} archived"}


# ============== BUILDS & PR METADATA ENDPOINTS ==============


@app.get("/api/pr-metadata")
async def get_pr_metadata():
    """
    Get PR metadata including conflict status and chain information.
    Returns a dict mapping {repo_slug}_{pr_id} to metadata.
    
    Uses cached data from the last sync when available (within 30s TTL).
    This significantly reduces API calls since metadata is fetched during sync.
    """
    import logging
    from datetime import datetime, timedelta
    logger = logging.getLogger(__name__)
    
    # Use cached results if available and recent (within 30 seconds)
    if _cached_sync_results["last_sync"]:
        cache_age = datetime.now() - _cached_sync_results["last_sync"]
        if cache_age < timedelta(seconds=30) and _cached_sync_results["all_prs"]:
            logger.debug("Using cached PR metadata from last sync")
            all_prs = _cached_sync_results["all_prs"]
            chains = _cached_sync_results["chains"]
            
            # Build metadata response from cache
            metadata: dict[str, dict] = {}
            for pr in all_prs:
                pr_key = f"{pr['repo_slug']}_{pr['pr_id']}"
                chain_info = chains.get(pr_key, {})
                
                metadata[pr_key] = {
                    "has_conflicts": pr.get("has_conflicts"),
                    "source_branch": pr.get("source_branch", ""),
                    "destination_branch": pr.get("destination_branch", ""),
                    "is_chained": chain_info.get("is_chained", False),
                    "chain_position": chain_info.get("chain_position", 1),
                    "chain_total": chain_info.get("chain_total", 1),
                    "depends_on": chain_info.get("depends_on", []),
                    "depended_by": chain_info.get("depended_by", []),
                    "is_authored_by_user": pr.get("is_authored_by_user", False),
                }
            
            return metadata
    
    # Fallback: fetch fresh data (uses cached PR lists from response_cache)
    sync_service = BitbucketSyncService()
    
    try:
        all_prs = await sync_service.get_all_open_prs_with_branches(
            check_conflicts_for_author_only=True
        )
        chains = sync_service.detect_pr_chains(all_prs)
        
        # Build metadata response
        metadata: dict[str, dict] = {}
        for pr in all_prs:
            pr_key = f"{pr['repo_slug']}_{pr['pr_id']}"
            chain_info = chains.get(pr_key, {})
            
            metadata[pr_key] = {
                "has_conflicts": pr.get("has_conflicts"),
                "source_branch": pr.get("source_branch", ""),
                "destination_branch": pr.get("destination_branch", ""),
                "is_chained": chain_info.get("is_chained", False),
                "chain_position": chain_info.get("chain_position", 1),
                "chain_total": chain_info.get("chain_total", 1),
                "depends_on": chain_info.get("depends_on", []),
                "depended_by": chain_info.get("depended_by", []),
                "is_authored_by_user": pr.get("is_authored_by_user", False),
            }
        
        return metadata
    except Exception as e:
        logger.error(f"Failed to fetch PR metadata: {e}", exc_info=True)
        return {}


@app.get("/api/builds")
async def get_builds(db: Session = Depends(get_db)):
    """
    Get build statuses for all PRs with active tasks.
    Returns a dict mapping {repo_slug}_{pr_id} to list of build statuses.
    
    Uses cached data from the last sync when available (within 30s TTL).
    This significantly reduces API calls since builds are fetched during sync.
    """
    import logging
    from datetime import datetime, timedelta
    logger = logging.getLogger(__name__)
    
    # Use cached results if available and recent (within 30 seconds)
    if _cached_sync_results["last_sync"]:
        cache_age = datetime.now() - _cached_sync_results["last_sync"]
        if cache_age < timedelta(seconds=30) and _cached_sync_results["builds_by_pr"]:
            logger.debug("Using cached build statuses from last sync")
            return _cached_sync_results["builds_by_pr"]
    
    # Fallback: fetch fresh builds for PRs with active tasks
    # Get unique PRs from active tasks
    tasks = db.query(Task).filter(
        Task.status != ModelTaskStatus.ARCHIVED.value,
        Task.comment_resolved != True
    ).all()
    
    # Group by repo_slug and pr_id
    prs_to_check: set = set()
    for task in tasks:
        prs_to_check.add((str(task.repo_slug), int(task.pr_id)))
    
    # Fetch builds for each PR
    sync_service = BitbucketSyncService()
    builds_by_pr: dict[str, list[dict]] = {}
    
    for (repo_slug, pr_id) in prs_to_check:
        try:
            builds = await sync_service.get_pr_build_statuses(repo_slug, pr_id)
            pr_key = f"{repo_slug}_{pr_id}"
            builds_by_pr[pr_key] = builds
        except Exception as e:
            logger.warning(f"Failed to fetch builds for {repo_slug}/PR#{pr_id}: {e}")
    
    return builds_by_pr


# ============== SYNC ENDPOINTS ==============


@app.post("/api/sync")
async def trigger_sync(
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
):
    """Manually trigger a sync with Bitbucket to fetch new comments for the current user."""
    background_tasks.add_task(sync_bitbucket_comments, current_user.id)
    return {"success": True, "message": "Sync triggered"}


@app.delete("/api/tasks")
def clear_all_tasks(db: Session = Depends(get_db)):
    """Delete all tasks from the database."""
    count = db.query(Task).count()
    db.query(Task).delete()
    db.commit()
    return {"success": True, "message": f"Deleted {count} tasks"}


@app.get("/api/sync/status")
async def get_sync_status():
    """Get the status of the sync scheduler."""
    return sync_scheduler.status


async def restart_sync_scheduler():
    """Restart the sync scheduler with current settings."""
    sync_scheduler.set_sync_callback(sync_bitbucket_comments)
    await restart_scheduler()


# ============== API STATS ENDPOINTS ==============


@app.get("/api/stats")
async def get_api_stats():
    """
    Get statistics about Bitbucket API calls made by the backend.
    
    Returns:
    - total_api_calls: Total number of API calls made
    - calls_for_author: Number of calls made for the configured author's PRs
    - calls_for_others: Number of calls made for other PRs (e.g., listing all PRs)
    - by_category: Breakdown by call type (list_prs, pr_details, pr_comments, etc.)
    - recent_calls: Last 20 API calls for debugging
    - cache_stats: Statistics about the response cache
    """
    stats = api_stats.get_summary()
    stats["cache_stats"] = response_cache.stats()
    stats["sync_cache"] = {
        "has_cached_data": bool(_cached_sync_results["all_prs"]),
        "cached_prs_count": len(_cached_sync_results["all_prs"]),
        "cached_builds_count": len(_cached_sync_results["builds_by_pr"]),
        "last_sync": _cached_sync_results["last_sync"].isoformat() if _cached_sync_results["last_sync"] else None,
    }
    return stats


@app.post("/api/stats/reset")
async def reset_api_stats():
    """Reset all API call statistics."""
    api_stats.reset()
    return {"success": True, "message": "API stats reset"}


@app.get("/api/config")
async def get_config():
    """
    Get current backend configuration.
    
    Returns:
    - repositories: List of repositories being monitored
    - author_filter: The configured author filter for PRs
    """
    from settings import get_all_settings
    settings = get_all_settings()
    
    return {
        "repositories": settings.get("repositories") or REPOSITORIES,
        "author_filter": settings.get("author_filter") or PR_AUTHOR_FILTER,
        "available_repositories": [
            "service-a",
            "service-b",
            "service-d",
            "service-c",
            "service-e",
            "service-f",
        ],
        "config_help": "Set BITBUCKET_REPOSITORIES env var to customize (comma-separated list)",
    }


@app.get("/api/repos/status")
async def get_repos_status():
    """
    Get health status for each configured repository.
    
    Returns connection status, open PR count, and last sync info per repo.
    """
    import logging
    from settings import get_all_settings
    logger = logging.getLogger(__name__)
    
    settings = get_all_settings()
    repos = settings.get("repositories") or REPOSITORIES
    
    status: dict = {}
    sync_service = BitbucketSyncService()
    
    for repo_slug in repos:
        try:
            # Get cached PR list (won't make new API call if cached)
            prs = await sync_service._fetch_repo_prs_cached(repo_slug)
            status[repo_slug] = {
                "connected": True,
                "open_prs": len(prs),
                "last_sync": _cached_sync_results.get("last_sync").isoformat() if _cached_sync_results.get("last_sync") else None,
            }
        except Exception as e:
            logger.warning(f"Failed to check status for {repo_slug}: {e}")
            status[repo_slug] = {
                "connected": False,
                "open_prs": 0,
                "last_sync": None,
                "error": str(e),
            }
    
    return status


# ============== SETTINGS ENDPOINTS ==============


@app.get("/api/settings")
async def get_settings():
    """Get all application settings."""
    from settings import get_all_settings
    return get_all_settings()


@app.put("/api/settings")
async def update_settings(request: dict):
    """Update application settings."""
    from settings import update_settings as do_update
    updated = do_update(request)
    await broadcast_update("settings_updated", updated)
    return updated


@app.get("/api/sync/config")
async def get_sync_config():
    """Get sync configuration."""
    from settings import get_setting
    return {
        "sync_enabled": get_setting("sync_enabled"),
        "sync_interval_minutes": get_setting("sync_interval_minutes"),
    }


@app.put("/api/sync/config")
async def update_sync_config(config: dict):
    """Update sync configuration and restart scheduler if needed."""
    from settings import set_setting, get_setting
    
    if "sync_enabled" in config:
        set_setting("sync_enabled", config["sync_enabled"])
    if "sync_interval_minutes" in config:
        set_setting("sync_interval_minutes", config["sync_interval_minutes"])
    
    # Restart scheduler with new config
    await restart_sync_scheduler()
    
    return {
        "sync_enabled": get_setting("sync_enabled"),
        "sync_interval_minutes": get_setting("sync_interval_minutes"),
    }


# ============== BULK ACTIONS ENDPOINT ==============


@app.post("/api/tasks/bulk")
async def bulk_action(
    request: dict,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Perform bulk actions on multiple tasks.
    
    Actions: accept, reject, move_to_comments, move_to_todo, archive
    """
    task_ids = request.get("task_ids", [])
    action = request.get("action", "")
    custom_instructions = request.get("custom_instructions")
    reason = request.get("reason")
    
    if not task_ids or not action:
        raise HTTPException(status_code=400, detail="task_ids and action are required")
    
    processed = 0
    failed = 0
    errors = []
    
    for task_id in task_ids:
        try:
            task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
            if not task:
                failed += 1
                errors.append(f"Task {task_id} not found")
                continue
            
            if action == "accept":
                if task.status != ModelTaskStatus.TODO.value:
                    failed += 1
                    errors.append(f"Task {task_id} not in Todo status")
                    continue
                task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="bulk_accept")
                task.action_type = ModelActionType.ACCEPT.value
                db.commit()
                background_tasks.add_task(process_accept_task, task_id, custom_instructions)
                processed += 1
                
            elif action == "reject":
                if task.status != ModelTaskStatus.TODO.value:
                    failed += 1
                    errors.append(f"Task {task_id} not in Todo status")
                    continue
                task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="bulk_reject")
                task.action_type = ModelActionType.REJECT.value
                db.commit()
                background_tasks.add_task(process_reject_task, task_id, reason)
                processed += 1
                
            elif action == "move_to_comments":
                if task.status not in [ModelTaskStatus.TODO.value, ModelTaskStatus.COMMENTS.value]:
                    failed += 1
                    errors.append(f"Task {task_id} cannot be moved to comments")
                    continue
                task.record_state_change(ModelTaskStatus.COMMENTS.value, trigger="bulk_move_to_comments")
                db.commit()
                processed += 1
                
            elif action == "move_to_todo":
                if task.status != ModelTaskStatus.COMMENTS.value:
                    failed += 1
                    errors.append(f"Task {task_id} not in Comments status")
                    continue
                task.record_state_change(ModelTaskStatus.TODO.value, trigger="bulk_move_to_todo")
                db.commit()
                processed += 1
                
            elif action == "archive":
                task.record_state_change(ModelTaskStatus.ARCHIVED.value, trigger="bulk_archive")
                db.commit()
                processed += 1
                
            else:
                failed += 1
                errors.append(f"Unknown action: {action}")
                
        except Exception as e:
            failed += 1
            errors.append(f"Error processing {task_id}: {str(e)}")
    
    await broadcast_update("tasks_bulk_updated", {"action": action, "count": processed})
    
    return {
        "success": failed == 0,
        "processed": processed,
        "failed": failed,
        "errors": errors[:10],  # Limit error messages
    }


# ============== RETRY ENDPOINT ==============


@app.post("/api/tasks/{task_id}/retry", response_model=TaskResponse)
async def retry_task(
    task_id: str,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Retry a failed task by clearing error and re-triggering the action."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    # Check if task has an error
    if not task.proposed_changes or not task.proposed_changes.get("error"):
        raise HTTPException(status_code=400, detail="Task has no error to retry")
    
    # Store the original action type before clearing
    original_action = task.action_type
    
    # Reset task state
    task.proposed_changes = None
    task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="retry")
    db.commit()
    
    # Re-trigger the original action
    if original_action == ModelActionType.ACCEPT.value:
        background_tasks.add_task(process_accept_task, task_id, None)
    elif original_action == ModelActionType.REJECT.value:
        background_tasks.add_task(process_reject_task, task_id, None)
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


# ============== CANCEL ENDPOINT ==============


@app.post("/api/tasks/{task_id}/cancel", response_model=TaskResponse)
async def cancel_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Cancel an in-progress task and move it back to todo."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if task.status != ModelTaskStatus.IN_PROGRESS.value:
        raise HTTPException(status_code=400, detail="Task is not in progress")
    
    task.proposed_changes = None
    task.action_type = None
    task.record_state_change(ModelTaskStatus.TODO.value, trigger="cancel")
    db.commit()
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


# ============== BACKGROUND TASKS ==============


async def process_accept_task(task_id: str, custom_instructions: Optional[str] = None):
    """Background task to process an accepted comment with AI agent."""
    from database import SessionLocal
    db = SessionLocal()
    
    try:
        task = db.query(Task).filter(Task.id == task_id).first()
        if not task:
            return
        
        # Progress callback to update task and broadcast
        async def update_progress(stage: str, percent: int):
            task.proposed_changes = {
                "type": "code_fix",
                "status": "in_progress",
                "stage": stage,
                "progress": percent,
            }
            db.commit()
            await broadcast_update("task_progress", {
                "id": task_id,
                "stage": stage,
                "progress": percent,
            })
        
        # Trigger Cursor Agent to fix the code
        agent = AgentTrigger()
        result = await agent.fix_code(
            repo_slug=task.repo_slug,
            pr_id=task.pr_id,
            comment_id=task.comment_id,
            comment_content=task.comment_content,
            file_path=task.file_path,
            line_number=task.line_number,
            custom_instructions=custom_instructions,
            progress_callback=update_progress,
        )
        
        # Update task with proposed changes
        task.proposed_changes = result
        task.record_state_change(ModelTaskStatus.REVIEW.value, trigger="agent_complete")
        db.commit()
        
        await broadcast_update("task_updated", task.to_dict())
        
    except Exception as e:
        # On failure, move back to todo with error
        task = db.query(Task).filter(Task.id == task_id).first()
        if task:
            task.record_state_change(ModelTaskStatus.TODO.value, trigger="agent_error")
            task.proposed_changes = {"error": str(e)}
            db.commit()
            await broadcast_update("task_error", {"id": task_id, "error": str(e)})
    finally:
        db.close()


async def process_reject_task(task_id: str, reason: Optional[str] = None):
    """Background task to draft a rejection response with AI agent."""
    from database import SessionLocal
    db = SessionLocal()
    
    try:
        task = db.query(Task).filter(Task.id == task_id).first()
        if not task:
            return
        
        # Progress callback to update task and broadcast
        async def update_progress(stage: str, percent: int):
            task.proposed_changes = {
                "type": "rejection",
                "status": "in_progress",
                "stage": stage,
                "progress": percent,
            }
            db.commit()
            await broadcast_update("task_progress", {
                "id": task_id,
                "stage": stage,
                "progress": percent,
            })
        
        # Trigger Cursor Agent to draft rejection
        agent = AgentTrigger()
        result = await agent.draft_rejection(
            repo_slug=task.repo_slug,
            pr_id=task.pr_id,
            comment_id=task.comment_id,
            comment_content=task.comment_content,
            reason=reason,
            progress_callback=update_progress,
        )
        
        # Update task with rejection draft
        task.proposed_changes = result
        task.record_state_change(ModelTaskStatus.REVIEW.value, trigger="agent_complete")
        db.commit()
        
        await broadcast_update("task_updated", task.to_dict())
        
    except Exception as e:
        task = db.query(Task).filter(Task.id == task_id).first()
        if task:
            task.record_state_change(ModelTaskStatus.TODO.value, trigger="agent_error")
            task.proposed_changes = {"error": str(e)}
            db.commit()
            await broadcast_update("task_error", {"id": task_id, "error": str(e)})
    finally:
        db.close()


async def process_approve_task(task_id: str, commit_message: Optional[str] = None):
    """Background task to commit, push, and resolve comment."""
    import logging
    logger = logging.getLogger(__name__)
    
    from database import SessionLocal
    db = SessionLocal()
    
    try:
        task = db.query(Task).filter(Task.id == task_id).first()
        if not task:
            return
        
        agent = AgentTrigger()
        
        if task.action_type == ModelActionType.ACCEPT.value:
            # Step 1: Commit and push the changes
            result = await agent.commit_and_push(
                repo_slug=task.repo_slug,
                pr_id=task.pr_id,
                comment_id=task.comment_id,
                proposed_changes=task.proposed_changes,
                commit_message=commit_message,
            )
            
            if result.get("error"):
                raise Exception(result.get("error"))
            
            task.commit_hash = result.get("commit_hash")
            
            # Step 2: Post a reply to the comment referencing the commit
            resolve_message = f"Fixed in commit {task.commit_hash}"
            if commit_message:
                resolve_message = f"{commit_message}\n\nAddressed in commit: {task.commit_hash}"
            
            resolve_result = await agent.resolve_comment(
                repo_slug=task.repo_slug,
                pr_id=task.pr_id,
                comment_id=task.comment_id,
                reply_message=resolve_message,
            )
            
            if not resolve_result.get("success"):
                logger.warning(f"Task {task_id}: Commit pushed but failed to resolve comment: {resolve_result.get('error')}")
                # Don't fail the task - the code was pushed successfully
                task.proposed_changes = {
                    **(task.proposed_changes or {}),
                    "resolve_warning": f"Code pushed but failed to resolve comment: {resolve_result.get('error')}"
                }
        else:
            # Post rejection reply and resolve
            rejection_message = task.proposed_changes.get("message", "")
            result = await agent.post_rejection(
                repo_slug=task.repo_slug,
                pr_id=task.pr_id,
                comment_id=task.comment_id,
                rejection_message=rejection_message,
            )
            
            if not result.get("success") and not result.get("partial_success"):
                raise Exception(result.get("error") or "Failed to post rejection")
            
            if result.get("partial_success"):
                logger.warning(f"Task {task_id}: Rejection posted but failed to resolve: {result.get('error')}")
                task.proposed_changes = {
                    **(task.proposed_changes or {}),
                    "resolve_warning": result.get("error")
                }
        
        task.record_state_change(ModelTaskStatus.DONE.value, trigger="approve")
        db.commit()
        
        await broadcast_update("task_updated", task.to_dict())
        
    except Exception as e:
        logger.error(f"Failed to approve task {task_id}: {e}", exc_info=True)
        task = db.query(Task).filter(Task.id == task_id).first()
        if task:
            task.proposed_changes = {
                **(task.proposed_changes or {}),
                "approval_error": str(e)
            }
            db.commit()
            await broadcast_update("task_error", {"id": task_id, "error": str(e)})
    finally:
        db.close()


async def process_quick_reply(task_id: str, message: str, action: str):
    """Background task to post a quick reply to a comment."""
    import logging
    logger = logging.getLogger(__name__)
    
    from database import SessionLocal
    db = SessionLocal()
    
    try:
        task = db.query(Task).filter(Task.id == task_id).first()
        if not task:
            return
        
        from services.bitbucket_sync import BitbucketSyncService
        bitbucket = BitbucketSyncService()
        
        if action == "reply_and_resolve":
            # Post reply and resolve
            result = await bitbucket.post_reply_and_resolve(
                repo_slug=task.repo_slug,
                pr_id=task.pr_id,
                comment_id=task.comment_id,
                message=message,
                for_author=True,
            )
            
            if result.get("success") or result.get("partial_success"):
                task.record_state_change(ModelTaskStatus.DONE.value, trigger="quick_reply")
                logger.info(f"Quick reply posted and resolved for task {task_id}")
            else:
                task.record_state_change(ModelTaskStatus.TODO.value, trigger="quick_reply_error")
                task.proposed_changes = {"error": result.get("error", "Failed to post reply")}
                logger.error(f"Quick reply failed for task {task_id}: {result}")
        else:
            # Reply only, don't resolve
            result = await bitbucket.post_comment_reply(
                repo_slug=task.repo_slug,
                pr_id=task.pr_id,
                parent_comment_id=task.comment_id,
                message=message,
                for_author=True,
            )
            
            if "error" not in result:
                logger.info(f"Quick reply posted for task {task_id}")
                # Task stays in current status
            else:
                task.proposed_changes = {"error": result.get("error", "Failed to post reply")}
                logger.error(f"Quick reply failed for task {task_id}: {result}")
        
        db.commit()
        await broadcast_update("task_updated", task.to_dict())
        
    except Exception as e:
        logger.error(f"Quick reply error for task {task_id}: {e}", exc_info=True)
        task = db.query(Task).filter(Task.id == task_id).first()
        if task:
            task.proposed_changes = {"error": str(e)}
            db.commit()
            await broadcast_update("task_error", {"id": task_id, "error": str(e)})
    finally:
        db.close()


async def sync_bitbucket_comments(user_id: Optional[str] = None):
    """
    Sync with Bitbucket to fetch new unresolved comments and update resolution status.
    
    Uses the unified full_sync() method which fetches all data in a single pass:
    - PR lists (with caching)
    - Comments for user's PRs (includes resolved IDs - no separate API calls needed)
    - Conflict status for user's PRs
    - Build statuses for user's PRs
    
    Also performs:
    - Updates comment content if it changed in Bitbucket
    - Marks tasks as resolved using IDs from the same comment fetch
    - Auto-archives tasks for PRs that are no longer open
    
    Results are cached for /api/pr-metadata and /api/builds to avoid duplicate calls.
    
    Args:
        user_id: The user ID to assign new tasks to. If None, tasks are created without a user.
    """
    import logging
    import os
    from datetime import datetime, timedelta
    logger = logging.getLogger(__name__)
    
    from database import SessionLocal
    db = SessionLocal()
    
    try:
        logger.info(f"Starting unified Bitbucket sync for user {user_id}...")
        sync_service = BitbucketSyncService()
        
        # Use unified sync to fetch everything in one pass
        sync_result = await sync_service.full_sync()
        new_tasks = sync_result["tasks"]
        resolved_comment_ids = sync_result["resolved_comment_ids"]
        open_pr_keys = sync_result["open_pr_keys"]
        
        # Cache the results for /api/pr-metadata and /api/builds
        global _cached_sync_results
        _cached_sync_results = {
            "all_prs": sync_result["all_prs"],
            "chains": sync_result["chains"],
            "builds_by_pr": sync_result["builds_by_pr"],
            "last_sync": datetime.now(),
        }
        
        created_count = 0
        skipped_count = 0
        updated_count = 0
        resolved_count = 0
        archived_count = 0
        
        # Build a lookup for new task data by ID for content comparison
        new_task_lookup = {t["id"]: t for t in new_tasks}
        
        for task_data in new_tasks:
            # Check if task already exists (for any user)
            existing = db.query(Task).filter(Task.id == task_data["id"]).first()
            if not existing:
                # Add user_id to new tasks
                task_data["user_id"] = user_id
                task = Task(**task_data)
                db.add(task)
                created_count += 1
                logger.info(f"Created new task: {task_data['id']} - {task_data['comment_author']} for user {user_id}")
            else:
                # Check if comment content changed (reviewer edited their comment)
                if existing.comment_content != task_data["comment_content"]:
                    existing.comment_content = task_data["comment_content"]
                    existing.updated_at = datetime.now()
                    updated_count += 1
                    logger.info(f"Updated task content: {task_data['id']}")
                    await broadcast_update("task_updated", existing.to_dict())
                skipped_count += 1
        
        # Mark tasks as resolved using IDs from the sync
        # This eliminates the need for separate get_comment_resolution_status API calls
        if resolved_comment_ids:
            unresolved_tasks = db.query(Task).filter(
                Task.comment_resolved != True,
                Task.status != ModelTaskStatus.ARCHIVED.value
            ).all()
            
            for task in unresolved_tasks:
                if task.comment_id in resolved_comment_ids:
                    task.comment_resolved = True
                    resolved_count += 1
                    logger.info(f"Marked task as resolved: {task.id}")
        
        # Auto-archive tasks for PRs that are no longer open (merged/closed)
        orphan_tasks = db.query(Task).filter(
            Task.status != ModelTaskStatus.ARCHIVED.value,
            Task.status != ModelTaskStatus.DONE.value,
        ).all()
        
        for task in orphan_tasks:
            pr_key = f"{task.repo_slug}_{task.pr_id}"
            if pr_key not in open_pr_keys:
                task.record_state_change(ModelTaskStatus.ARCHIVED.value, trigger="pr_closed")
                archived_count += 1
                logger.info(f"Auto-archived task {task.id} - PR no longer open")
        
        # Auto-cleanup: archive old done tasks
        DONE_RETENTION_DAYS = int(os.getenv("DONE_RETENTION_DAYS", "7"))
        cutoff = datetime.now() - timedelta(days=DONE_RETENTION_DAYS)
        
        old_done = db.query(Task).filter(
            Task.status == ModelTaskStatus.DONE.value,
            Task.updated_at < cutoff,
        ).all()
        
        cleanup_count = 0
        for task in old_done:
            task.record_state_change(ModelTaskStatus.ARCHIVED.value, trigger="auto_cleanup")
            cleanup_count += 1
            logger.info(f"Auto-archived old done task: {task.id}")
        
        db.commit()
        
        logger.info(f"Sync complete: {created_count} new, {updated_count} updated, {skipped_count} unchanged, {resolved_count} resolved, {archived_count} archived (PR closed), {cleanup_count} cleaned up")
        
        # Update scheduler's last sync time
        sync_scheduler.update_last_sync()
        
        await broadcast_update("sync_complete", {
            "new_tasks": created_count,
            "updated": updated_count,
            "skipped": skipped_count, 
            "resolved": resolved_count,
            "archived": archived_count,
            "cleaned_up": cleanup_count,
            "total_found": len(new_tasks)
        })
        
    except Exception as e:
        logger.error(f"Sync failed: {e}", exc_info=True)
        await broadcast_update("sync_error", {"error": str(e)})
    finally:
        db.close()


# ============== HEALTH CHECK ==============


@app.get("/health")
async def health_check():
    """Health check endpoint."""
    return {"status": "healthy", "service": "pr-kanban"}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
