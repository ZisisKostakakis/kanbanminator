"""Pydantic schemas for API request/response validation."""

from datetime import datetime
from typing import Optional, Any
from pydantic import BaseModel
from enum import Enum


class TaskStatus(str, Enum):
    COMMENTS = "comments"  # Reply-only comments (no resolve button in Bitbucket)
    TODO = "todo"
    IN_PROGRESS = "in_progress"
    REVIEW = "review"
    DONE = "done"
    ARCHIVED = "archived"


class ActionType(str, Enum):
    ACCEPT = "accept"
    REJECT = "reject"


class TaskBase(BaseModel):
    workspace: str
    repo_slug: str
    pr_id: int
    pr_title: Optional[str] = None
    pr_branch: Optional[str] = None
    comment_id: int
    comment_author: Optional[str] = None
    comment_content: Optional[str] = None
    comment_resolved: bool = False
    file_path: Optional[str] = None
    line_number: Optional[int] = None
    code_context: Optional[str] = None


class TaskCreate(TaskBase):
    pass


class TaskResponse(TaskBase):
    id: str
    status: TaskStatus
    action_type: Optional[ActionType] = None
    ignored: bool = False
    state_history: Optional[list] = None
    proposed_changes: Optional[dict] = None
    commit_hash: Optional[str] = None
    created_at: Optional[datetime] = None
    updated_at: Optional[datetime] = None

    class Config:
        from_attributes = True


class TasksByColumn(BaseModel):
    comments: list[TaskResponse]  # Reply-only comments (no resolve button)
    todo: list[TaskResponse]
    in_progress: list[TaskResponse]
    review: list[TaskResponse]
    done: list[TaskResponse]


class AcceptRequest(BaseModel):
    """Request to accept and fix a comment."""
    custom_instructions: Optional[str] = None


class RejectRequest(BaseModel):
    """Request to reject a comment with a reason."""
    reason: Optional[str] = None


class ApproveRequest(BaseModel):
    """Request to approve changes and push."""
    commit_message: Optional[str] = None


class EditProposedChanges(BaseModel):
    """Edit the proposed changes before approval."""
    proposed_changes: dict


class AgentStatus(BaseModel):
    """Status of the AI agent processing a task."""
    task_id: str
    status: str  # running, completed, failed
    message: Optional[str] = None
    progress: Optional[int] = None  # 0-100


# ============== SETTINGS SCHEMAS ==============


class SyncConfig(BaseModel):
    """Sync configuration settings."""
    sync_enabled: bool = False
    sync_interval_minutes: int = 5  # 1, 5, 10, 30


class SyncStatus(BaseModel):
    """Current sync status."""
    last_sync_time: Optional[datetime] = None
    next_sync_time: Optional[datetime] = None
    sync_enabled: bool = False
    sync_interval_minutes: int = 5
    is_syncing: bool = False


class AppSettings(BaseModel):
    """Full application settings."""
    sync_enabled: bool = False
    sync_interval_minutes: int = 5
    repositories: list[str] = []
    author_filter: str = ""
    collapsed_columns: list[str] = []
    theme: str = "dark"
    notifications_enabled: bool = False


class UpdateSettingsRequest(BaseModel):
    """Request to update settings."""
    sync_enabled: Optional[bool] = None
    sync_interval_minutes: Optional[int] = None
    repositories: Optional[list[str]] = None
    author_filter: Optional[str] = None
    collapsed_columns: Optional[list[str]] = None
    theme: Optional[str] = None
    notifications_enabled: Optional[bool] = None


# ============== BULK ACTION SCHEMAS ==============


class BulkActionRequest(BaseModel):
    """Request for bulk task actions."""
    task_ids: list[str]
    action: str  # accept, reject, move_to_comments, archive, move_to_todo
    custom_instructions: Optional[str] = None  # For accept action
    reason: Optional[str] = None  # For reject action


class BulkActionResponse(BaseModel):
    """Response from bulk action."""
    success: bool
    processed: int
    failed: int
    errors: list[str] = []


# ============== USER SCHEMAS ==============


class UserResponse(BaseModel):
    """User response schema."""
    id: str
    email: str
    name: str
    picture: Optional[str] = None
    bitbucket_author_filter: Optional[str] = None
    created_at: Optional[datetime] = None
    last_login: Optional[datetime] = None

    class Config:
        from_attributes = True


class UserUpdate(BaseModel):
    """Update user settings."""
    bitbucket_author_filter: Optional[str] = None


# ============== QUICK REPLY SCHEMAS ==============


class QuickReplyBase(BaseModel):
    """Base quick reply schema."""
    label: str
    message: str
    action: str  # "reply_only" | "reply_and_resolve"
    order: int = 0


class QuickReplyCreate(QuickReplyBase):
    """Create quick reply request."""
    pass


class QuickReplyUpdate(BaseModel):
    """Update quick reply request."""
    label: Optional[str] = None
    message: Optional[str] = None
    action: Optional[str] = None
    order: Optional[int] = None


class QuickReplyResponse(QuickReplyBase):
    """Quick reply response schema."""
    id: str
    user_id: str

    class Config:
        from_attributes = True


class ApplyQuickReplyRequest(BaseModel):
    """Request to apply a quick reply to a task."""
    pass  # No additional fields needed, reply_id is in URL


class CustomReplyRequest(BaseModel):
    """Request to post a custom reply to a comment."""
    message: str
