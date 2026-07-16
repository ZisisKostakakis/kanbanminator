"""
PR Kanban - FastAPI Backend

A Kanban board for managing PR review comments with AI-assisted code changes.
"""

import asyncio
import json
import logging
import os
from collections import deque
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Optional, Callable, List
from urllib.parse import urlencode

from fastapi import FastAPI, Depends, HTTPException, BackgroundTasks, WebSocket, WebSocketDisconnect, Query
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import RedirectResponse
from pydantic import BaseModel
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
    CustomReplyRequest,
)
from services.bitbucket_sync import BitbucketSyncService, api_stats, response_cache, REPOSITORIES, PR_AUTHOR_FILTER
from services.agent_trigger import AgentTrigger
from services.push_queue import push_queue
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

# Recent broadcast events, kept for HTTP polling clients (GET /api/events).
# Used where a long-lived WebSocket isn't available, e.g. Lambda behind API Gateway.
_event_buffer: deque = deque(maxlen=200)
_event_seq = 0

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
    
    # Set up push queue service
    push_queue.set_broadcast_callback(broadcast_update)
    push_queue.set_process_callback(process_queued_approval)
    await push_queue.start()
    
    yield
    
    # Cleanup on shutdown
    await push_queue.stop()
    await sync_scheduler.stop()


app = FastAPI(
    title="Kanbanminator",
    description="Kanban board for managing PR review comments with AI-assisted code changes",
    version="0.1.0",
    lifespan=lifespan,
)

# CORS for frontend
_cors_origins = os.getenv("CORS_ORIGINS", "http://localhost:5173,http://localhost:3000").split(",")
app.add_middleware(
    CORSMiddleware,
    allow_origins=_cors_origins,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


# Broadcast updates to all connected WebSocket clients
async def broadcast_update(event_type: str, data: dict):
    """Send update to all connected WebSocket clients."""
    global _event_seq
    _event_seq += 1
    _event_buffer.append({"seq": _event_seq, "type": event_type, "data": data})
    message = json.dumps({"type": event_type, "data": data})
    for client in connected_clients:
        try:
            await client.send_text(message)
        except:
            pass


@app.get("/api/events")
async def get_events(
    after: int = Query(-1),
    current_user: User = Depends(get_current_user),
):
    """Poll for broadcast events. HTTP fallback for hosts without WebSocket support.

    Clients pass the last seen seq as `after`; -1 means "just give me the cursor".
    If `after` is ahead of the current seq, the server restarted (e.g. Lambda cold
    start reseeded the demo DB) — `reset: true` tells the client to refetch state.
    """
    if after < 0:
        return {"latest_seq": _event_seq, "events": [], "reset": False}
    if after > _event_seq or (_event_buffer and after < _event_buffer[0]["seq"] - 1):
        # Server restarted, or the client fell behind the buffer window
        return {"latest_seq": _event_seq, "events": [], "reset": True}
    events = [e for e in _event_buffer if e["seq"] > after]
    return {"latest_seq": _event_seq, "events": events, "reset": False}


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


# ============== BITBUCKET OAUTH ENDPOINTS ==============


from services.bitbucket_auth import (
    get_authorization_url,
    connect_bitbucket_account,
    clear_bitbucket_tokens,
    is_bitbucket_oauth_configured,
    BitbucketOAuthError,
)


@app.get("/api/bitbucket/connect")
async def bitbucket_connect(
    current_user: User = Depends(get_current_user),
):
    """
    Initiate Bitbucket OAuth flow.
    Returns the authorization URL to redirect the user to.
    """
    from settings import is_demo_mode
    if is_demo_mode():
        return {"authorization_url": "#demo-mode"}

    if not is_bitbucket_oauth_configured():
        raise HTTPException(
            status_code=500,
            detail="Bitbucket OAuth not configured. Contact administrator."
        )
    
    try:
        # Use user ID as state for CSRF protection
        auth_url = get_authorization_url(state=current_user.id)
        return {"authorization_url": auth_url}
    except BitbucketOAuthError as e:
        raise HTTPException(status_code=500, detail=str(e))


@app.get("/api/bitbucket/callback")
async def bitbucket_callback(
    code: str = Query(...),
    state: str = Query(None),
    db: Session = Depends(get_db),
):
    """
    Handle Bitbucket OAuth callback.
    Stores tokens and redirects back to frontend.
    """
    try:
        # Find user by state (user ID)
        if not state:
            raise HTTPException(status_code=400, detail="Missing state parameter")
        
        user = db.query(User).filter(User.id == state).first()
        if not user:
            raise HTTPException(status_code=400, detail="Invalid state - user not found")
        
        # Complete OAuth flow
        account_id, username = await connect_bitbucket_account(db, user, code)
        
        # Redirect back to frontend settings with success
        redirect_url = f"{FRONTEND_URL}/?bitbucket_connected=true&bitbucket_username={username}"
        return RedirectResponse(url=redirect_url)
        
    except BitbucketOAuthError as e:
        import logging
        logging.error(f"Bitbucket OAuth error: {e}", exc_info=True)
        from urllib.parse import quote
        redirect_url = f"{FRONTEND_URL}/?bitbucket_error={quote(str(e))}"
        return RedirectResponse(url=redirect_url)
    except Exception as e:
        import logging
        logging.error(f"Bitbucket callback error: {e}", exc_info=True)
        from urllib.parse import quote
        redirect_url = f"{FRONTEND_URL}/?bitbucket_error={quote('Failed to connect Bitbucket account')}"
        return RedirectResponse(url=redirect_url)


@app.post("/api/bitbucket/disconnect")
async def bitbucket_disconnect(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Disconnect Bitbucket account by clearing stored tokens.
    """
    from settings import is_demo_mode
    if is_demo_mode():
        return {"success": True, "message": "Bitbucket account disconnected (demo)"}

    if not current_user.is_bitbucket_connected:
        raise HTTPException(status_code=400, detail="Bitbucket account not connected")
    
    clear_bitbucket_tokens(db, current_user)
    return {"success": True, "message": "Bitbucket account disconnected"}


@app.get("/api/bitbucket/status")
async def bitbucket_status(
    current_user: User = Depends(get_current_user),
):
    """
    Get the current Bitbucket connection status.
    """
    from settings import is_demo_mode
    if is_demo_mode():
        return {
            "connected": True,
            "username": "demo-user",
            "account_id": "demo-account-id",
            "oauth_configured": True,
        }

    return {
        "connected": current_user.is_bitbucket_connected,
        "username": current_user.bitbucket_username,
        "account_id": current_user.bitbucket_account_id,
        "oauth_configured": is_bitbucket_oauth_configured(),
    }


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
    from settings import is_demo_mode
    if is_demo_mode():
        return {"success": True, "message": "Quick reply applied (demo)"}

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


@app.post("/api/tasks/{task_id}/custom-reply")
async def post_custom_reply(
    task_id: str,
    request: CustomReplyRequest,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Post a custom reply to a comment without accepting or rejecting.
    This allows replying to a comment while keeping the task in its current status.
    """
    from settings import is_demo_mode
    if is_demo_mode():
        return {"success": True, "message": "Custom reply sent (demo)"}

    # Get the task
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    if not request.message or not request.message.strip():
        raise HTTPException(status_code=400, detail="Message cannot be empty")
    
    # Post the custom reply in background (reply_only action keeps task in current status)
    background_tasks.add_task(
        process_quick_reply,
        task_id,
        request.message.strip(),
        "reply_only",  # Don't resolve the comment
    )
    
    await broadcast_update("task_updated", task.to_dict())
    
    return {"success": True, "message": "Custom reply sent"}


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
    include_ignored: bool = False,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Get all tasks for the current user, organized by column/status.
    
    Args:
        include_ignored: If True, include ignored tasks in the response
    """
    from sqlalchemy import or_
    
    # Base query: non-archived tasks
    query = db.query(Task).filter(
        Task.user_id == current_user.id,
        Task.status != ModelTaskStatus.ARCHIVED.value,
    )
    
    # Filter out ignored tasks unless explicitly requested
    if not include_ignored:
        query = query.filter(Task.ignored != True)
    
    # Show all non-archived tasks, but:
    # - For non-DONE tasks: exclude resolved comments (they're handled)
    # - For DONE tasks: show even if resolved (retain until PR is merged)
    tasks = query.filter(
        or_(
            Task.status == ModelTaskStatus.DONE.value,  # Always show DONE tasks
            Task.comment_resolved != True  # For other statuses, exclude resolved
        )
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
    from settings import is_demo_mode
    if is_demo_mode():
        task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
        if not task:
            raise HTTPException(status_code=404, detail="Task not found")
        task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="accept")
        task.action_type = ModelActionType.ACCEPT.value
        db.commit()
        await broadcast_update("task_updated", task.to_dict())
        background_tasks.add_task(_demo_simulate_accept, task_id)
        return task.to_dict()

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
    from settings import is_demo_mode
    if is_demo_mode():
        task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
        if not task:
            raise HTTPException(status_code=404, detail="Task not found")
        task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="reject")
        task.action_type = ModelActionType.REJECT.value
        db.commit()
        await broadcast_update("task_updated", task.to_dict())
        background_tasks.add_task(_demo_simulate_reject, task_id)
        return task.to_dict()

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
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Approve proposed changes: commit, push, and resolve the comment.
    Adds task to the push queue for sequential processing.
    Moves task from Review to Done when completed.
    """
    from settings import is_demo_mode
    if is_demo_mode():
        task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
        if not task:
            raise HTTPException(status_code=404, detail="Task not found")
        task.record_state_change(ModelTaskStatus.DONE.value, trigger="approve")
        db.commit()
        await broadcast_update("task_updated", task.to_dict())
        return task.to_dict()

    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")

    if task.status != ModelTaskStatus.REVIEW.value:
        raise HTTPException(status_code=400, detail="Task must be in Review status")

    # Get branch name - required for queue key
    branch = task.pr_branch
    if not branch:
        # Try to get from Bitbucket if not stored
        try:
            sync_service = BitbucketSyncService(user=current_user, db=db)
            pr_details = await sync_service.get_pr_details(task.repo_slug, task.pr_id)
            branch = pr_details.get("source_branch", "")
            if branch:
                task.pr_branch = branch
                db.commit()
        except Exception as e:
            import logging
            logging.warning(f"Could not get branch for task {task_id}: {e}")

    if not branch:
        raise HTTPException(status_code=400, detail="Could not determine PR branch")
    
    # Add to push queue for sequential processing
    position = await push_queue.enqueue(
        task_id=task_id,
        user_id=str(current_user.id),
        repo_slug=task.repo_slug,
        branch=branch,
        commit_message=request.commit_message,
        action_type=task.action_type or "accept",
    )
    
    # Update task with queue info
    if task.proposed_changes is None:
        task.proposed_changes = {}
    task.proposed_changes["queue_position"] = position
    task.proposed_changes["queued_at"] = datetime.now().isoformat()
    db.commit()
    
    await broadcast_update("task_queued", {
        "id": task_id,
        "position": position,
        "branch": branch,
    })
    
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


@app.post("/api/tasks/{task_id}/ignore")
async def ignore_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Mark a task as ignored (no action needed).
    
    Ignored tasks are hidden from the board but not deleted.
    They can be viewed by passing include_ignored=true to GET /api/tasks.
    """
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    task.ignored = True
    db.commit()
    
    await broadcast_update("task_ignored", {"id": task_id, "ignored": True})
    return {"success": True, "message": f"Task {task_id} ignored"}


@app.post("/api/tasks/{task_id}/unignore")
async def unignore_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Unignore a previously ignored task."""
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    task.ignored = False
    db.commit()
    
    await broadcast_update("task_unignored", {"id": task_id, "ignored": False})
    return {"success": True, "message": f"Task {task_id} unignored"}


@app.get("/api/tasks/ignored/count")
async def get_ignored_count(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Get the count of ignored tasks for the current user."""
    count = db.query(Task).filter(
        Task.user_id == current_user.id,
        Task.ignored == True,
        Task.status != ModelTaskStatus.ARCHIVED.value,
    ).count()
    
    return {"count": count}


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
    from settings import is_demo_mode
    logger = logging.getLogger(__name__)

    # Demo mode: return mock metadata
    if is_demo_mode():
        return {
            "myapp_123": {
                "has_conflicts": False,
                "source_branch": "feature/user-profile",
                "destination_branch": "main",
                "is_chained": False,
                "chain_position": 1,
                "chain_total": 1,
                "depends_on": [],
                "depended_by": [],
                "is_authored_by_user": True,
            },
            "myapp_124": {
                "has_conflicts": False,
                "source_branch": "feature/password-reset",
                "destination_branch": "main",
                "is_chained": False,
                "chain_position": 1,
                "chain_total": 1,
                "depends_on": [],
                "depended_by": [],
                "is_authored_by_user": True,
            },
        }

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
    from settings import get_all_settings
    settings = get_all_settings()
    repos = settings.get("repositories") or REPOSITORIES
    sync_service = BitbucketSyncService()
    
    try:
        all_prs = await sync_service.get_all_open_prs_with_branches(
            repos=repos,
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
    from settings import is_demo_mode
    logger = logging.getLogger(__name__)

    # Demo mode: return mock build statuses
    if is_demo_mode():
        return {
            "myapp_123": [
                {
                    "key": "ci-build",
                    "name": "CI Build",
                    "state": "SUCCESSFUL",
                    "url": "https://demo.example.com/builds/123",
                    "description": "All checks passed",
                }
            ],
            "myapp_124": [
                {
                    "key": "ci-build",
                    "name": "CI Build",
                    "state": "INPROGRESS",
                    "url": "https://demo.example.com/builds/124",
                    "description": "Running tests...",
                }
            ],
        }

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
    from settings import is_demo_mode

    if is_demo_mode():
        # Send sync_complete event to stop spinner in frontend
        await broadcast_update("sync_complete", {
            "new_tasks": 0,
            "updated_tasks": 0,
            "resolved_tasks": 0,
        })
        return {"success": True, "message": "Demo data already loaded"}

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
    from settings import get_all_settings, is_demo_mode
    settings = get_all_settings()

    if is_demo_mode():
        return {
            "repositories": ["myapp", "backend"],
            "author_filter": "demo-user",
            "available_repositories": ["myapp", "backend", "frontend", "infra"],
            "config_help": "Set BITBUCKET_REPOSITORIES env var to customize (comma-separated list)",
        }

    return {
        "repositories": settings.get("repositories") or REPOSITORIES,
        "author_filter": settings.get("author_filter") or PR_AUTHOR_FILTER,
        "available_repositories": REPOSITORIES,
        "config_help": "Set BITBUCKET_REPOSITORIES env var to customize (comma-separated list)",
    }


@app.get("/api/repos/status")
async def get_repos_status():
    """
    Get health status for each configured repository.
    
    Returns connection status, open PR count, and last sync info per repo.
    """
    import logging
    from settings import get_all_settings, is_demo_mode
    logger = logging.getLogger(__name__)

    if is_demo_mode():
        return {
            "myapp": {"connected": True, "open_prs": 3, "last_sync": None},
            "backend": {"connected": True, "open_prs": 3, "last_sync": None},
            "frontend": {"connected": True, "open_prs": 1, "last_sync": None},
            "infra": {"connected": True, "open_prs": 0, "last_sync": None},
        }

    settings = get_all_settings()
    repos = settings.get("repositories") or REPOSITORIES

    status: dict = {}
    sync_service = BitbucketSyncService()
    
    for repo_slug in repos:
        try:
            # Count PRs filtered by author (same as kanban board), not all repo PRs
            prs = await sync_service.get_open_prs(repo_slug)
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
    from settings import set_setting, get_setting, is_demo_mode
    if is_demo_mode():
        return {
            "sync_enabled": config.get("sync_enabled", False),
            "sync_interval_minutes": config.get("sync_interval_minutes", 5),
        }
    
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
    
    Actions: accept, reject, approve, move_to_comments, move_to_todo, archive, ignore, unignore
    """
    from settings import is_demo_mode as _is_demo_mode
    task_ids = request.get("task_ids", [])
    action = request.get("action", "")
    custom_instructions = request.get("custom_instructions")
    reason = request.get("reason")
    commit_message = request.get("commit_message")

    if not task_ids or not action:
        raise HTTPException(status_code=400, detail="task_ids and action are required")

    if _is_demo_mode():
        # In demo mode, simulate bulk state transitions without external calls
        processed = 0
        for task_id in task_ids:
            task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
            if not task:
                continue
            if action == "accept" and task.status == ModelTaskStatus.TODO.value:
                task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="bulk_accept")
                task.action_type = ModelActionType.ACCEPT.value
                db.commit()
                await broadcast_update("task_updated", task.to_dict())
                background_tasks.add_task(_demo_simulate_accept, task_id)
            elif action == "reject" and task.status == ModelTaskStatus.TODO.value:
                task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="bulk_reject")
                task.action_type = ModelActionType.REJECT.value
                db.commit()
                await broadcast_update("task_updated", task.to_dict())
                background_tasks.add_task(_demo_simulate_reject, task_id)
            elif action == "approve" and task.status == ModelTaskStatus.REVIEW.value:
                task.record_state_change(ModelTaskStatus.DONE.value, trigger="bulk_approve")
                db.commit()
                await broadcast_update("task_updated", task.to_dict())
            elif action in ("move_to_comments", "move_to_todo", "archive", "ignore", "unignore"):
                # These are pure state transitions, handled below in normal flow
                pass
            processed += 1
        if action not in ("move_to_comments", "move_to_todo", "archive", "ignore", "unignore"):
            return {"processed": processed, "failed": 0, "errors": []}
    
    processed = 0
    failed = 0
    errors = []
    queued_positions = []  # Track queue positions for approve action
    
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
            
            elif action == "approve":
                # Bulk approve uses the push queue
                if task.status != ModelTaskStatus.REVIEW.value:
                    failed += 1
                    errors.append(f"Task {task_id} not in Review status")
                    continue
                
                # Get branch name
                branch = task.pr_branch
                if not branch:
                    try:
                        sync_service = BitbucketSyncService(user=current_user, db=db)
                        pr_details = await sync_service.get_pr_details(task.repo_slug, task.pr_id)
                        branch = pr_details.get("source_branch", "")
                        if branch:
                            task.pr_branch = branch
                    except Exception as e:
                        logging.warning(f"Could not get branch for task {task_id}: {e}")
                
                if not branch:
                    failed += 1
                    errors.append(f"Task {task_id}: could not determine branch")
                    continue
                
                # Add to push queue
                position = await push_queue.enqueue(
                    task_id=task_id,
                    user_id=str(current_user.id),
                    repo_slug=task.repo_slug,
                    branch=branch,
                    commit_message=commit_message,
                    action_type=task.action_type or "accept",
                )
                
                # Update task with queue info
                if task.proposed_changes is None:
                    task.proposed_changes = {}
                task.proposed_changes["queue_position"] = position
                task.proposed_changes["queued_at"] = datetime.now().isoformat()
                db.commit()
                
                queued_positions.append({"task_id": task_id, "position": position, "branch": branch})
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
                
            elif action == "ignore":
                task.ignored = True
                db.commit()
                processed += 1
                
            elif action == "unignore":
                task.ignored = False
                db.commit()
                processed += 1
                
            else:
                failed += 1
                errors.append(f"Unknown action: {action}")
                
        except Exception as e:
            failed += 1
            errors.append(f"Error processing {task_id}: {str(e)}")
    
    await broadcast_update("tasks_bulk_updated", {"action": action, "count": processed})
    
    result = {
        "success": failed == 0,
        "processed": processed,
        "failed": failed,
        "errors": errors[:10],  # Limit error messages
    }
    
    # Include queue positions for approve action
    if action == "approve" and queued_positions:
        result["queued"] = queued_positions
    
    return result


# ============== RETRY ENDPOINT ==============


@app.post("/api/tasks/{task_id}/retry", response_model=TaskResponse)
async def retry_task(
    task_id: str,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Retry a failed task by clearing error and re-triggering the action."""
    from settings import is_demo_mode
    if is_demo_mode():
        task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
        if not task:
            raise HTTPException(status_code=404, detail="Task not found")
        task.proposed_changes = None
        task.record_state_change(ModelTaskStatus.IN_PROGRESS.value, trigger="retry")
        db.commit()
        await broadcast_update("task_updated", task.to_dict())
        background_tasks.add_task(_demo_simulate_accept, task_id)
        return task.to_dict()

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
    from settings import is_demo_mode
    if is_demo_mode():
        task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
        if not task:
            raise HTTPException(status_code=404, detail="Task not found")
        task.proposed_changes = None
        task.action_type = None
        task.record_state_change(ModelTaskStatus.TODO.value, trigger="cancel")
        db.commit()
        await broadcast_update("task_updated", task.to_dict())
        return task.to_dict()

    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")

    if task.status != ModelTaskStatus.IN_PROGRESS.value:
        raise HTTPException(status_code=400, detail="Task is not in progress")

    # Cleanup any task workspace that was created
    if task.action_type == ModelActionType.ACCEPT.value:
        try:
            agent = AgentTrigger(user=current_user, db=db)
            await agent.cleanup_task(task.repo_slug, task_id)
        except Exception as e:
            logging.warning(f"Failed to cleanup task workspace on cancel: {e}")
    
    task.proposed_changes = None
    task.action_type = None
    task.record_state_change(ModelTaskStatus.TODO.value, trigger="cancel")
    db.commit()
    
    await broadcast_update("task_updated", task.to_dict())
    return task.to_dict()


# ============== DEMO BACKGROUND TASKS ==============


async def _demo_simulate_accept(task_id: str):
    """Simulate AI agent processing for demo mode - moves task to review with fake diff."""
    import asyncio
    from database import SessionLocal
    db = SessionLocal()
    try:
        await asyncio.sleep(3)
        task = db.query(Task).filter(Task.id == task_id).first()
        if not task:
            return
        for stage, pct in [("Cloning repository...", 20), ("Analysing comment...", 50), ("Applying fix...", 80)]:
            task.proposed_changes = {"type": "code_fix", "status": "in_progress", "stage": stage, "progress": pct}
            db.commit()
            await broadcast_update("task_progress", {"id": task_id, "stage": stage, "progress": pct})
            await asyncio.sleep(1)
        task.proposed_changes = {
            "type": "code_fix",
            "status": "complete",
            "diff": "--- a/src/example.py\n+++ b/src/example.py\n@@ -10,7 +10,7 @@\n-    return data\n+    return validated_data",
            "files_changed": ["src/example.py"],
            "commit_message": "Fix: address review comment",
        }
        task.record_state_change(ModelTaskStatus.REVIEW.value, trigger="agent_complete")
        db.commit()
        await broadcast_update("task_updated", task.to_dict())
    finally:
        db.close()


async def _demo_simulate_reject(task_id: str):
    """Simulate AI agent drafting rejection for demo mode."""
    import asyncio
    from database import SessionLocal
    db = SessionLocal()
    try:
        await asyncio.sleep(2)
        task = db.query(Task).filter(Task.id == task_id).first()
        if not task:
            return
        task.proposed_changes = {
            "type": "rejection",
            "status": "complete",
            "reply_message": "Thank you for the feedback. After careful consideration, we believe the current implementation is correct because it follows the project's established patterns. The behavior you mentioned is intentional.",
        }
        task.record_state_change(ModelTaskStatus.REVIEW.value, trigger="agent_complete")
        db.commit()
        await broadcast_update("task_updated", task.to_dict())
    finally:
        db.close()


# ============== DEMO RESET ==============


@app.post("/api/demo/reset")
async def reset_demo():
    """Reset demo data to initial seed state. Only available in demo mode."""
    from settings import is_demo_mode
    if not is_demo_mode():
        raise HTTPException(status_code=404, detail="Not found")
    from database import SessionLocal
    from models import seed_demo_tasks, Task as TaskModel
    from auth import get_demo_user
    db = SessionLocal()
    try:
        demo_user = get_demo_user(db)
        db.query(TaskModel).filter(TaskModel.user_id == demo_user.id).delete()
        db.commit()
        seed_demo_tasks(db, demo_user.id)
        db.commit()
        tasks = db.query(TaskModel).filter(TaskModel.user_id == demo_user.id).all()
        await broadcast_update("tasks_reset", {"tasks": [t.to_dict() for t in tasks]})
        return {"status": "ok"}
    finally:
        db.close()


# ============== BACKGROUND TASKS ==============


async def process_accept_task(task_id: str, custom_instructions: Optional[str] = None):
    """Background task to process an accepted comment with AI agent."""
    from database import SessionLocal
    db = SessionLocal()
    
    try:
        task = db.query(Task).filter(Task.id == task_id).first()
        if not task:
            return
        
        # Get the user for per-user workspace support
        user = db.query(User).filter(User.id == task.user_id).first() if task.user_id else None
        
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
        
        # Log callback to stream agent output in real-time
        async def stream_log(line: str, stream_type: str):
            """Broadcast agent log lines for real-time monitoring."""
            await broadcast_update("task_log", {
                "id": task_id,
                "line": line,
                "stream_type": stream_type,  # "stdout" or "stderr"
            })
        
        # Trigger Cursor Agent to fix the code (pass user and db for per-user workspace)
        # Use task_id to create an isolated clean clone workspace
        agent = AgentTrigger(user=user, db=db)
        result = await agent.fix_code(
            repo_slug=task.repo_slug,
            pr_id=task.pr_id,
            comment_id=task.comment_id,
            comment_content=task.comment_content,
            file_path=task.file_path,
            line_number=task.line_number,
            custom_instructions=custom_instructions,
            progress_callback=update_progress,
            task_id=task_id,  # Use task ID for clean isolated workspace
            log_callback=stream_log,  # Stream agent output for monitoring
        )
        
        # Update task with proposed changes
        task.proposed_changes = result
        task.record_state_change(ModelTaskStatus.REVIEW.value, trigger="agent_complete")
        db.commit()
        
        await broadcast_update("task_updated", task.to_dict())
        
    except Exception as e:
        # On failure, move back to todo with error and cleanup workspace
        task = db.query(Task).filter(Task.id == task_id).first()
        if task:
            task.record_state_change(ModelTaskStatus.TODO.value, trigger="agent_error")
            task.proposed_changes = {"error": str(e)}
            db.commit()
            await broadcast_update("task_error", {"id": task_id, "error": str(e)})
            
            # Cleanup any task workspace that was created
            try:
                if user:
                    await agent.cleanup_task(task.repo_slug, task_id)
            except Exception as cleanup_error:
                logging.warning(f"Failed to cleanup task workspace after error: {cleanup_error}")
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
        
        # Get the user for per-user support
        user = db.query(User).filter(User.id == task.user_id).first() if task.user_id else None
        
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
        
        # Trigger Cursor Agent to draft rejection (pass user and db for per-user support)
        agent = AgentTrigger(user=user, db=db)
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
        
        # Get the user for per-user workspace support
        user = db.query(User).filter(User.id == task.user_id).first() if task.user_id else None
        
        # Pass user and db for per-user workspace support
        agent = AgentTrigger(user=user, db=db)
        
        if task.action_type == ModelActionType.ACCEPT.value:
            # Step 1: Commit and push the changes from the clean task workspace
            result = await agent.commit_and_push(
                repo_slug=task.repo_slug,
                pr_id=task.pr_id,
                comment_id=task.comment_id,
                proposed_changes=task.proposed_changes,
                commit_message=commit_message,
                task_id=task_id,  # Use task ID to find the isolated workspace
                branch=task.pr_branch,  # Fallback branch from task metadata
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
            
            # Cleanup task workspace on error (if it exists)
            try:
                if user and task.action_type == ModelActionType.ACCEPT.value:
                    await agent.cleanup_task(task.repo_slug, task_id)
            except Exception as cleanup_error:
                logger.warning(f"Failed to cleanup task workspace after approval error: {cleanup_error}")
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
        
        # Get the user for per-user Bitbucket access
        user = db.query(User).filter(User.id == task.user_id).first() if task.user_id else None
        
        from services.bitbucket_sync import BitbucketSyncService
        bitbucket = BitbucketSyncService(user=user, db=db)
        
        # Helper to append reply to comment_content
        def append_reply_to_content(reply_message: str):
            """Append the new reply to the task's comment_content."""
            author_name = user.name if user else "You"
            # Format the reply in the same format as Bitbucket conversation threads
            new_reply = f"\n\n---\n\n**{author_name}** (Reply):\n{reply_message}"
            task.comment_content = (task.comment_content or "") + new_reply
        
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
                append_reply_to_content(message)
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
                append_reply_to_content(message)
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


async def process_queued_approval(
    task_id: str,
    commit_message: Optional[str],
    status_callback: Callable,
) -> dict:
    """
    Process an approved task from the push queue.
    
    This is called by the PushQueueService for each queued approval.
    Handles commit, push, and comment resolution sequentially.
    
    Args:
        task_id: The task ID to process
        commit_message: Optional commit message
        status_callback: Callback to update queue status
        
    Returns:
        Dict with result (success/error and commit_hash)
    """
    from database import SessionLocal
    db = SessionLocal()
    
    try:
        task = db.query(Task).filter(Task.id == task_id).first()
        if not task:
            return {"error": "Task not found"}
        
        # Get the user for per-user workspace support
        user = db.query(User).filter(User.id == task.user_id).first() if task.user_id else None
        
        # Pass user and db for per-user workspace support
        agent = AgentTrigger(user=user, db=db)
        
        if task.action_type == ModelActionType.ACCEPT.value:
            # Step 1: Commit the changes
            await status_callback("committing")
            
            # Step 2: Push changes (this handles rebase if needed)
            await status_callback("pushing")
            
            result = await agent.commit_and_push(
                repo_slug=task.repo_slug,
                pr_id=task.pr_id,
                comment_id=task.comment_id,
                proposed_changes=task.proposed_changes,
                commit_message=commit_message,
                task_id=task_id,
                branch=task.pr_branch,
            )
            
            if result.get("error"):
                task.proposed_changes = {
                    **(task.proposed_changes or {}),
                    "approval_error": result.get("error")
                }
                db.commit()
                await broadcast_update("task_error", {"id": task_id, "error": result.get("error")})
                return {"error": result.get("error")}
            
            task.commit_hash = result.get("commit_hash")
            
            # Step 3: Resolve the comment
            await status_callback("resolving")
            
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
                logging.warning(f"Task {task_id}: Commit pushed but failed to resolve comment: {resolve_result.get('error')}")
                task.proposed_changes = {
                    **(task.proposed_changes or {}),
                    "resolve_warning": f"Code pushed but failed to resolve comment: {resolve_result.get('error')}"
                }
        else:
            # Post rejection reply and resolve
            await status_callback("resolving")
            
            rejection_message = task.proposed_changes.get("message", "") if task.proposed_changes else ""
            result = await agent.post_rejection(
                repo_slug=task.repo_slug,
                pr_id=task.pr_id,
                comment_id=task.comment_id,
                rejection_message=rejection_message,
            )
            
            if not result.get("success") and not result.get("partial_success"):
                error = result.get("error") or "Failed to post rejection"
                task.proposed_changes = {
                    **(task.proposed_changes or {}),
                    "approval_error": error
                }
                db.commit()
                await broadcast_update("task_error", {"id": task_id, "error": error})
                return {"error": error}
            
            if result.get("partial_success"):
                logging.warning(f"Task {task_id}: Rejection posted but failed to resolve: {result.get('error')}")
                task.proposed_changes = {
                    **(task.proposed_changes or {}),
                    "resolve_warning": result.get("error")
                }
        
        # Mark task as done
        task.record_state_change(ModelTaskStatus.DONE.value, trigger="approve_queued")
        
        # Clear queue info from proposed_changes
        if task.proposed_changes:
            task.proposed_changes.pop("queue_position", None)
            task.proposed_changes.pop("queued_at", None)
        
        db.commit()
        
        await broadcast_update("task_updated", task.to_dict())
        
        return {
            "success": True,
            "commit_hash": task.commit_hash,
        }
        
    except Exception as e:
        logging.error(f"Failed to process queued approval for task {task_id}: {e}", exc_info=True)
        task = db.query(Task).filter(Task.id == task_id).first()
        if task:
            task.proposed_changes = {
                **(task.proposed_changes or {}),
                "approval_error": str(e)
            }
            db.commit()
            await broadcast_update("task_error", {"id": task_id, "error": str(e)})
        return {"error": str(e)}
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
    from settings import get_all_settings, is_demo_mode
    db = SessionLocal()

    # Demo mode: skip sync, tasks already seeded
    if is_demo_mode():
        logger.info("Demo mode: skipping Bitbucket sync")
        await broadcast_message({"type": "sync_complete", "data": {"new_tasks": 0, "updated_tasks": 0}})
        return
    
    try:
        logger.info(f"Starting unified Bitbucket sync for user {user_id}...")
        
        # Use ticked repos from settings; empty list means use env default
        settings = get_all_settings()
        repos = settings.get("repositories") or REPOSITORIES
        
        # Get user for per-user Bitbucket access
        user = db.query(User).filter(User.id == user_id).first() if user_id else None
        
        # Use per-user BitbucketSyncService if user is connected
        sync_service = BitbucketSyncService(user=user, db=db)
        
        # Use unified sync to fetch everything in one pass (using settings repos)
        sync_result = await sync_service.full_sync(repos=repos)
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
                
                # Convert Bitbucket's created_on to created_at
                if "created_on" in task_data:
                    bitbucket_timestamp = task_data.pop("created_on")
                    if bitbucket_timestamp:
                        # Parse ISO format timestamp from Bitbucket (e.g., "2024-01-15T10:30:00.000000+00:00")
                        try:
                            parsed_dt = datetime.fromisoformat(bitbucket_timestamp.replace("Z", "+00:00"))
                            # Store as naive datetime (strip timezone for SQLite compatibility)
                            task_data["created_at"] = parsed_dt.replace(tzinfo=None)
                        except (ValueError, AttributeError):
                            pass  # Let the database set the default if parsing fails
                
                task = Task(**task_data)
                db.add(task)
                created_count += 1
                logger.info(f"Created new task: {task_data['id']} - {task_data['comment_author']} for user {user_id}")
            else:
                # IMPORTANT: Preserve the existing task's status - never reset to "todo"
                # Tasks that have progressed (in_progress, review, done) should keep their status
                # We only update content-related fields, never status
                current_status = existing.status
                
                # Check if comment content changed (reviewer edited their comment)
                content_changed = existing.comment_content != task_data["comment_content"]
                # Also update code_context if it wasn't previously set or has changed
                code_context_changed = (
                    task_data.get("code_context") and 
                    existing.code_context != task_data.get("code_context")
                )
                
                # If the comment is unresolved in Bitbucket but marked resolved in DB, reset it
                # This handles the case where a reviewer un-resolves a comment
                comment_resolved_reset = False
                if existing.comment_resolved and task_data["id"] in new_task_lookup:
                    # The comment is in the unresolved list from Bitbucket, so it's not resolved
                    existing.comment_resolved = False
                    comment_resolved_reset = True
                    logger.info(f"Reset comment_resolved to False for task: {task_data['id']} (comment was un-resolved in Bitbucket)")
                
                # Fix created_at if it was set to sync time instead of Bitbucket comment time
                created_at_fixed = False
                if "created_on" in task_data:
                    bitbucket_timestamp = task_data.get("created_on")
                    if bitbucket_timestamp:
                        try:
                            bitbucket_created = datetime.fromisoformat(bitbucket_timestamp.replace("Z", "+00:00"))
                            # Convert to naive datetime for comparison (strip timezone info)
                            bitbucket_created_naive = bitbucket_created.replace(tzinfo=None)
                            # Update if the existing created_at is significantly different (more than 1 minute)
                            if existing.created_at and abs((existing.created_at - bitbucket_created_naive).total_seconds()) > 60:
                                existing.created_at = bitbucket_created_naive
                                created_at_fixed = True
                        except (ValueError, AttributeError):
                            pass
                
                if content_changed or code_context_changed or created_at_fixed or comment_resolved_reset:
                    if content_changed:
                        existing.comment_content = task_data["comment_content"]
                    if code_context_changed:
                        existing.code_context = task_data.get("code_context")
                    existing.updated_at = datetime.now()
                    updated_count += 1
                    
                    # Verify status was not accidentally changed
                    if existing.status != current_status:
                        logger.error(f"BUG DETECTED: Task {task_data['id']} status changed from {current_status} to {existing.status} during sync! Restoring...")
                        existing.status = current_status
                    
                    if created_at_fixed:
                        logger.info(f"Fixed created_at for task: {task_data['id']}")
                    elif comment_resolved_reset:
                        pass  # Already logged above
                    else:
                        logger.info(f"Updated task content: {task_data['id']} (status preserved: {current_status})")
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
        # This includes DONE tasks - they should be archived when PR is merged
        orphan_tasks = db.query(Task).filter(
            Task.status != ModelTaskStatus.ARCHIVED.value,
        ).all()
        
        for task in orphan_tasks:
            pr_key = f"{task.repo_slug}_{task.pr_id}"
            if pr_key not in open_pr_keys:
                task.record_state_change(ModelTaskStatus.ARCHIVED.value, trigger="pr_closed")
                archived_count += 1
                logger.info(f"Auto-archived task {task.id} - PR no longer open")
        
        # Auto-cleanup: archive old done tasks ONLY if their PR is also closed
        # Tasks should persist until the PR is merged/closed, then they get archived
        # This ensures we don't lose done tasks while the PR is still open
        DONE_RETENTION_DAYS = int(os.getenv("DONE_RETENTION_DAYS", "7"))
        cutoff = datetime.now() - timedelta(days=DONE_RETENTION_DAYS)
        
        old_done = db.query(Task).filter(
            Task.status == ModelTaskStatus.DONE.value,
            Task.updated_at < cutoff,
        ).all()
        
        cleanup_count = 0
        for task in old_done:
            # Only archive if the PR is also closed (not in open_pr_keys)
            pr_key = f"{task.repo_slug}_{task.pr_id}"
            if pr_key not in open_pr_keys:
                task.record_state_change(ModelTaskStatus.ARCHIVED.value, trigger="auto_cleanup")
                cleanup_count += 1
                logger.info(f"Auto-archived old done task (PR closed): {task.id}")
        
        db.commit()
        
        # Count inline comments for stats
        inline_count = sum(1 for t in new_tasks if t.get("file_path"))
        with_context_count = sum(1 for t in new_tasks if t.get("code_context"))
        
        logger.info(f"Sync complete: {created_count} new, {updated_count} updated, {skipped_count} unchanged, {resolved_count} resolved, {archived_count} archived (PR closed), {cleanup_count} cleaned up")
        logger.info(f"Code context: {inline_count} inline comments, {with_context_count} with code context fetched")
        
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


# ============== PUSH QUEUE ENDPOINTS ==============


@app.get("/api/queue/status")
async def get_queue_status(
    current_user: User = Depends(get_current_user),
):
    """
    Get the status of the push queue for the current user.
    
    Returns:
    - queues: List of active queues by (repo, branch)
    - items: All queued/processing items
    - total_pending: Total items waiting in queue
    - total_processing: Total items currently being processed
    """
    return push_queue.get_queue_status(user_id=str(current_user.id))


@app.get("/api/queue/task/{task_id}")
async def get_queue_item_status(
    task_id: str,
    current_user: User = Depends(get_current_user),
):
    """Get the queue status of a specific task."""
    status = push_queue.get_item_status(task_id)
    if not status:
        raise HTTPException(status_code=404, detail="Task not in queue")
    
    # Verify user owns this task
    if status.get("user_id") != str(current_user.id):
        raise HTTPException(status_code=403, detail="Access denied")
    
    return status


@app.post("/api/queue/task/{task_id}/cancel")
async def cancel_queued_task(
    task_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Cancel a task that is waiting in the push queue.
    
    Only works for tasks that are still queued (not currently processing).
    """
    # Verify user owns this task
    task = db.query(Task).filter(Task.id == task_id, Task.user_id == current_user.id).first()
    if not task:
        raise HTTPException(status_code=404, detail="Task not found")
    
    # Try to cancel in queue
    success = await push_queue.cancel(task_id)
    
    if not success:
        raise HTTPException(
            status_code=400, 
            detail="Task cannot be cancelled (not in queue or already processing)"
        )
    
    # Clear queue info from task
    if task.proposed_changes:
        task.proposed_changes.pop("queue_position", None)
        task.proposed_changes.pop("queued_at", None)
        task.proposed_changes["cancelled"] = True
        task.proposed_changes["cancelled_at"] = datetime.now().isoformat()
    
    db.commit()
    
    await broadcast_update("task_updated", task.to_dict())
    
    return {"success": True, "message": f"Task {task_id} cancelled from queue"}


@app.get("/api/queue/branch/{repo_slug}/{branch:path}")
async def get_branch_queue(
    repo_slug: str,
    branch: str,
    current_user: User = Depends(get_current_user),
):
    """
    Get all queued items for a specific branch.
    
    Args:
        repo_slug: Repository slug
        branch: Branch name (can contain slashes)
    """
    return push_queue.get_queue_for_branch(
        user_id=str(current_user.id),
        repo_slug=repo_slug,
        branch=branch,
    )


# ============== PR REBASE ENDPOINTS ==============


@app.get("/api/prs")
async def get_pull_requests(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get all open pull requests for the current user with chain info and rebase status.
    """
    from settings import is_demo_mode

    if is_demo_mode():
        default_chain_info = {"is_root": True, "parent_pr_id": None, "child_pr_ids": [], "chain_depth": 0, "chain_id": None}
        default_rebase_status = {"needs_rebase": False, "behind_count": 0, "has_conflicts": False, "conflict_files": [], "in_progress": False}
        return [
            {
                "id": 123,
                "repo_slug": "myapp",
                "workspace": "demo-workspace",
                "title": "Add user profile validation",
                "source_branch": "feature/user-profile",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "has_conflicts": False,
                "chain_info": default_chain_info,
                "rebase_status": default_rebase_status,
                "commits": [],
                "created_on": "2025-01-10T10:00:00Z",
                "updated_on": "2025-01-12T14:30:00Z",
            },
            {
                "id": 124,
                "repo_slug": "myapp",
                "workspace": "demo-workspace",
                "title": "Implement password reset flow",
                "source_branch": "feature/password-reset",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "has_conflicts": False,
                "chain_info": default_chain_info,
                "rebase_status": {"needs_rebase": True, "behind_count": 3, "has_conflicts": False, "conflict_files": [], "in_progress": False},
                "commits": [],
                "created_on": "2025-01-08T09:00:00Z",
                "updated_on": "2025-01-11T16:00:00Z",
            },
            {
                "id": 125,
                "repo_slug": "myapp",
                "workspace": "demo-workspace",
                "title": "Fix SQL injection vulnerability",
                "source_branch": "bugfix/sql-injection",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "has_conflicts": True,
                "chain_info": default_chain_info,
                "rebase_status": {"needs_rebase": True, "behind_count": 7, "has_conflicts": True, "conflict_files": ["src/database/queries.py"], "in_progress": False},
                "commits": [],
                "created_on": "2025-01-05T11:00:00Z",
                "updated_on": "2025-01-09T13:45:00Z",
            },
            {
                "id": 201,
                "repo_slug": "backend",
                "workspace": "demo-workspace",
                "title": "Add webhook integration",
                "source_branch": "feature/webhooks",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "has_conflicts": False,
                "chain_info": default_chain_info,
                "rebase_status": default_rebase_status,
                "commits": [],
                "created_on": "2025-01-13T08:00:00Z",
                "updated_on": "2025-01-13T08:00:00Z",
            },
            {
                "id": 130,
                "repo_slug": "myapp",
                "workspace": "demo-workspace",
                "title": "Optimize image loading performance",
                "source_branch": "feature/image-optimization",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "has_conflicts": False,
                "chain_info": default_chain_info,
                "rebase_status": {"needs_rebase": True, "behind_count": 2, "has_conflicts": False, "conflict_files": [], "in_progress": False},
                "commits": [],
                "created_on": "2025-01-14T09:00:00Z",
                "updated_on": "2025-01-14T09:00:00Z",
            },
            {
                "id": 202,
                "repo_slug": "backend",
                "workspace": "demo-workspace",
                "title": "Add rate limiting middleware",
                "source_branch": "feature/rate-limiting",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "has_conflicts": False,
                "chain_info": default_chain_info,
                "rebase_status": default_rebase_status,
                "commits": [],
                "created_on": "2025-01-15T11:00:00Z",
                "updated_on": "2025-01-15T11:00:00Z",
            },
            {
                "id": 203,
                "repo_slug": "backend",
                "workspace": "demo-workspace",
                "title": "Migrate to PostgreSQL",
                "source_branch": "feature/postgres-migration",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "has_conflicts": True,
                "chain_info": default_chain_info,
                "rebase_status": {"needs_rebase": True, "behind_count": 12, "has_conflicts": True, "conflict_files": ["src/database/config.py", "src/database/models.py"], "in_progress": False},
                "commits": [],
                "created_on": "2024-12-20T10:00:00Z",
                "updated_on": "2025-01-10T15:00:00Z",
            },
        ]

    from services.rebase_service import RebaseService

    rebase_service = RebaseService(db=db, user=current_user)
    prs = await rebase_service.get_all_prs()
    return prs


@app.get("/api/prs/{repo_slug}/{pr_id}/commits")
async def get_pr_commits(
    repo_slug: str,
    pr_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get commits for a specific PR (for squash preview).
    """
    from settings import is_demo_mode

    if is_demo_mode():
        return [
            {
                "hash": "a1b2c3d4e5f6",
                "message": "Initial implementation",
                "author": "demo-user",
                "date": "2025-01-10T10:00:00Z",
            },
            {
                "hash": "b2c3d4e5f6a1",
                "message": "Add validation and error handling",
                "author": "demo-user",
                "date": "2025-01-11T12:00:00Z",
            },
            {
                "hash": "c3d4e5f6a1b2",
                "message": "Fix edge cases from code review",
                "author": "demo-user",
                "date": "2025-01-12T14:30:00Z",
            },
        ]

    from services.rebase_service import RebaseService

    rebase_service = RebaseService(db=db, user=current_user)
    commits = await rebase_service.get_pr_commits(repo_slug, pr_id)
    return commits


@app.post("/api/rebase/{repo_slug}/{pr_id}")
async def rebase_pr(
    repo_slug: str,
    pr_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Rebase a PR's source branch onto its destination branch.
    """
    from settings import is_demo_mode

    if is_demo_mode():
        return {
            "success": True,
            "message": "PR rebased successfully (demo mode)",
            "new_commit_hash": "demo_rebase_abc123",
            "conflicts": None,
            "error": None,
        }

    from services.rebase_service import RebaseService

    rebase_service = RebaseService(db=db, user=current_user)
    result = await rebase_service.rebase_pr(repo_slug, pr_id)
    
    if not result.success and not result.conflicts:
        raise HTTPException(status_code=400, detail=result.error or result.message)
    
    return {
        "success": result.success,
        "message": result.message,
        "new_commit_hash": result.new_commit_hash,
        "conflicts": {
            "pr_id": result.conflicts.pr_id,
            "repo_slug": result.conflicts.repo_slug,
            "in_progress": result.conflicts.in_progress,
            "files": [{"path": f.path, "ours": f.ours, "theirs": f.theirs, "base": f.base} for f in result.conflicts.files],
            "current_step": result.conflicts.current_step,
            "total_steps": result.conflicts.total_steps,
        } if result.conflicts else None,
        "error": result.error,
    }


class SquashRebaseRequest(BaseModel):
    squash_message: str
    commit_hashes: Optional[List[str]] = None  # If provided, only squash these commits


@app.post("/api/rebase/{repo_slug}/{pr_id}/squash")
async def squash_rebase_pr(
    repo_slug: str,
    pr_id: int,
    request: SquashRebaseRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Squash selected commits and rebase onto destination.
    If commit_hashes is provided, only those commits will be squashed.
    Otherwise, all commits will be squashed.
    """
    from settings import is_demo_mode

    if is_demo_mode():
        return {
            "success": True,
            "message": "PR squashed and rebased successfully (demo mode)",
            "new_commit_hash": "demo_squash_def456",
            "conflicts": None,
            "error": None,
        }

    from services.rebase_service import RebaseService

    rebase_service = RebaseService(db=db, user=current_user)
    result = await rebase_service.squash_rebase_pr(
        repo_slug, 
        pr_id, 
        request.squash_message,
        request.commit_hashes
    )
    
    if not result.success and not result.conflicts:
        raise HTTPException(status_code=400, detail=result.error or result.message)
    
    return {
        "success": result.success,
        "message": result.message,
        "new_commit_hash": result.new_commit_hash,
        "conflicts": {
            "pr_id": result.conflicts.pr_id,
            "repo_slug": result.conflicts.repo_slug,
            "in_progress": result.conflicts.in_progress,
            "files": [{"path": f.path, "ours": f.ours, "theirs": f.theirs, "base": f.base} for f in result.conflicts.files],
        } if result.conflicts else None,
        "error": result.error,
    }


@app.post("/api/rebase/{repo_slug}/{pr_id}/sync-main")
async def sync_pr_with_main(
    repo_slug: str,
    pr_id: int,
    background_tasks: BackgroundTasks,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Sync a PR with the main/master branch using cursor-agent.

    This creates a clean workspace, uses cursor-agent to perform the rebase
    (handling any conflicts intelligently), and pushes the result.
    """
    from settings import is_demo_mode

    if is_demo_mode():
        return {
            "success": True,
            "message": "Sync with main completed (demo mode)",
            "new_commit_hash": "demo_sync_mno345",
            "conflicts": None,
            "error": None,
        }

    from services.agent_trigger import AgentTrigger
    
    # Create a unique sync operation ID for tracking
    import uuid
    sync_id = f"sync_{repo_slug}_{pr_id}_{uuid.uuid4().hex[:8]}"
    
    # Track sync progress in memory (could be moved to DB for persistence)
    sync_status = {
        "id": sync_id,
        "repo_slug": repo_slug,
        "pr_id": pr_id,
        "status": "starting",
        "progress": 0,
        "message": "Starting sync with main...",
    }
    
    async def run_sync():
        """Run the sync operation in the background."""
        nonlocal sync_status
        
        # Create a new database session for the background task
        from database import SessionLocal
        bg_db = SessionLocal()
        
        try:
            # Reload the user in this session
            user = bg_db.query(User).filter(User.id == current_user.id).first()
            if not user:
                sync_status["status"] = "error"
                sync_status["message"] = "User not found"
                await broadcast_update("sync_error", sync_status)
                return
            
            agent = AgentTrigger(user=user, db=bg_db)
            
            async def update_progress(stage: str, percent: int):
                sync_status["status"] = stage
                sync_status["progress"] = percent
                sync_status["message"] = f"Sync in progress: {stage}"
                await broadcast_update("sync_progress", sync_status)
            
            async def stream_log(line: str, stream_type: str):
                # Broadcast log lines for real-time monitoring
                await broadcast_update("sync_log", {
                    "id": sync_id,
                    "line": line,
                    "stream_type": stream_type,
                })
            
            result = await agent.sync_with_main(
                repo_slug=repo_slug,
                pr_id=pr_id,
                progress_callback=update_progress,
                log_callback=stream_log,
            )
            
            if result.get("success"):
                sync_status["status"] = "completed"
                sync_status["progress"] = 100
                sync_status["message"] = result.get("message", "Sync completed successfully")
                sync_status["new_commit_hash"] = result.get("new_commit_hash")
                # Include repo_slug and pr_id for frontend optimistic updates
                sync_status["repo_slug"] = repo_slug
                sync_status["pr_id"] = pr_id
                await broadcast_update("sync_completed", sync_status)
            else:
                sync_status["status"] = "error"
                sync_status["message"] = result.get("message", "Sync failed")
                sync_status["error"] = result.get("error")
                await broadcast_update("sync_error", sync_status)
                
        except Exception as e:
            logging.error(f"Sync with main failed: {e}", exc_info=True)
            sync_status["status"] = "error"
            sync_status["message"] = f"Sync failed: {str(e)}"
            sync_status["error"] = str(e)
            await broadcast_update("sync_error", sync_status)
        finally:
            bg_db.close()
    
    # Start the sync in the background
    background_tasks.add_task(run_sync)
    
    # Return immediately with the sync ID for tracking
    return {
        "success": True,
        "message": "Sync operation started",
        "sync_id": sync_id,
        "status": "starting",
    }


@app.post("/api/rebase/chain/{repo_slug}/{pr_id}")
async def cascade_rebase_chain(
    repo_slug: str,
    pr_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Cascade rebase an entire PR chain starting from the root.
    """
    from settings import is_demo_mode

    if is_demo_mode():
        return {
            "success": True,
            "message": "Chain rebased successfully (demo mode)",
            "new_commit_hash": "demo_chain_ghi789",
            "conflicts": None,
            "error": None,
        }

    from services.rebase_service import RebaseService
    
    rebase_service = RebaseService(db=db, user=current_user)
    result = await rebase_service.cascade_rebase_chain(repo_slug, pr_id)
    
    if not result.success and not result.conflicts:
        raise HTTPException(status_code=400, detail=result.error or result.message)
    
    return {
        "success": result.success,
        "message": result.message,
        "new_commit_hash": result.new_commit_hash,
        "conflicts": {
            "pr_id": result.conflicts.pr_id,
            "repo_slug": result.conflicts.repo_slug,
            "in_progress": result.conflicts.in_progress,
            "files": [{"path": f.path, "ours": f.ours, "theirs": f.theirs, "base": f.base} for f in result.conflicts.files],
        } if result.conflicts else None,
        "error": result.error,
    }


@app.get("/api/conflicts/{repo_slug}/{pr_id}")
async def get_conflict_state(
    repo_slug: str,
    pr_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Get the current conflict state for a PR if a rebase is in progress.
    """
    from settings import is_demo_mode

    if is_demo_mode():
        return {
            "pr_id": pr_id,
            "repo_slug": repo_slug,
            "in_progress": False,
            "files": [],
            "current_step": 0,
            "total_steps": 0,
        }

    from services.rebase_service import RebaseService
    
    rebase_service = RebaseService(db=db, user=current_user)
    conflict_state = await rebase_service.get_conflict_state(repo_slug, pr_id)
    
    if not conflict_state:
        return {
            "pr_id": pr_id,
            "repo_slug": repo_slug,
            "in_progress": False,
            "files": [],
            "current_step": 0,
            "total_steps": 0,
        }
    
    return {
        "pr_id": conflict_state.pr_id,
        "repo_slug": conflict_state.repo_slug,
        "in_progress": conflict_state.in_progress,
        "files": [
            {"path": f.path, "ours": f.ours, "theirs": f.theirs, "base": f.base, "resolved": f.resolved}
            for f in conflict_state.files
        ],
        "current_step": conflict_state.current_step,
        "total_steps": conflict_state.total_steps,
    }


class ConflictResolution(BaseModel):
    path: str
    content: str


class ResolveConflictsRequest(BaseModel):
    resolutions: list[ConflictResolution]


@app.post("/api/conflicts/{repo_slug}/{pr_id}/resolve")
async def resolve_conflicts(
    repo_slug: str,
    pr_id: int,
    request: ResolveConflictsRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Submit conflict resolutions and continue the rebase.
    """
    from settings import is_demo_mode

    if is_demo_mode():
        return {
            "success": True,
            "message": "Conflicts resolved (demo mode)",
            "new_commit_hash": "demo_resolved_jkl012",
            "conflicts": None,
            "error": None,
        }

    from services.rebase_service import RebaseService
    
    rebase_service = RebaseService(db=db, user=current_user)
    result = await rebase_service.resolve_conflicts(
        repo_slug, 
        pr_id, 
        [{"path": r.path, "content": r.content} for r in request.resolutions]
    )
    
    if not result.success and not result.conflicts:
        raise HTTPException(status_code=400, detail=result.error or result.message)
    
    return {
        "success": result.success,
        "message": result.message,
        "new_commit_hash": result.new_commit_hash,
        "conflicts": {
            "pr_id": result.conflicts.pr_id,
            "repo_slug": result.conflicts.repo_slug,
            "in_progress": result.conflicts.in_progress,
            "files": [{"path": f.path, "ours": f.ours, "theirs": f.theirs, "base": f.base} for f in result.conflicts.files],
        } if result.conflicts else None,
        "error": result.error,
    }


@app.post("/api/conflicts/{repo_slug}/{pr_id}/abort")
async def abort_rebase(
    repo_slug: str,
    pr_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Abort an in-progress rebase.
    """
    from settings import is_demo_mode

    if is_demo_mode():
        return {"success": True, "message": "Rebase aborted (demo mode)"}

    from services.rebase_service import RebaseService
    
    rebase_service = RebaseService(db=db, user=current_user)
    result = await rebase_service.abort_rebase(repo_slug, pr_id)
    
    if not result.get("success"):
        raise HTTPException(status_code=400, detail=result.get("error", "Failed to abort rebase"))
    
    return result


# ============== HEALTH CHECK ==============


@app.get("/health")
async def health_check():
    """Health check endpoint."""
    return {"status": "healthy", "service": "pr-kanban"}


if __name__ == "__main__":
    import uvicorn
    uvicorn.run(app, host="0.0.0.0", port=8000)
