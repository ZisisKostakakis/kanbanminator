"""SQLAlchemy models for PR Kanban tasks."""

from datetime import datetime
from enum import Enum
from typing import Optional
import uuid

from sqlalchemy import Column, String, Integer, Text, DateTime, JSON, Boolean, ForeignKey
from sqlalchemy.orm import relationship
from sqlalchemy.sql import func

from database import Base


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


class User(Base):
    """Represents an authenticated user."""
    
    __tablename__ = "users"
    
    id = Column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    google_id = Column(String, unique=True, index=True, nullable=False)
    email = Column(String, unique=True, index=True, nullable=False)
    name = Column(String, nullable=False)
    picture = Column(String, nullable=True)
    bitbucket_author_filter = Column(String, nullable=True)  # Per-user PR author filter
    
    # Bitbucket OAuth tokens (encrypted)
    bitbucket_access_token = Column(Text, nullable=True)  # Encrypted access token
    bitbucket_refresh_token = Column(Text, nullable=True)  # Encrypted refresh token
    bitbucket_token_expires_at = Column(DateTime, nullable=True)  # Token expiration time
    bitbucket_account_id = Column(String, nullable=True)  # Bitbucket account UUID
    bitbucket_username = Column(String, nullable=True)  # Bitbucket display name
    
    created_at = Column(DateTime, server_default=func.now())
    last_login = Column(DateTime, server_default=func.now(), onupdate=func.now())
    
    # Relationships
    tasks = relationship("Task", back_populates="user")
    quick_replies = relationship("QuickReply", back_populates="user", cascade="all, delete-orphan")
    
    @property
    def is_bitbucket_connected(self) -> bool:
        """Check if the user has connected their Bitbucket account."""
        return bool(self.bitbucket_access_token)
    
    @property
    def is_bitbucket_token_expired(self) -> bool:
        """Check if the Bitbucket access token has expired."""
        if not self.bitbucket_token_expires_at:
            return True
        from datetime import datetime
        return datetime.utcnow() >= self.bitbucket_token_expires_at
    
    def to_dict(self) -> dict:
        """Convert to dictionary for API responses."""
        return {
            "id": self.id,
            "email": self.email,
            "name": self.name,
            "picture": self.picture,
            "bitbucket_author_filter": self.bitbucket_author_filter,
            "bitbucket_connected": self.is_bitbucket_connected,
            "bitbucket_username": self.bitbucket_username,
            "created_at": self.created_at.isoformat() if self.created_at else None,
            "last_login": self.last_login.isoformat() if self.last_login else None,
        }


class QuickReply(Base):
    """Predefined quick reply templates for users."""
    
    __tablename__ = "quick_replies"
    
    id = Column(String, primary_key=True, default=lambda: str(uuid.uuid4()))
    user_id = Column(String, ForeignKey("users.id"), nullable=False)
    label = Column(String, nullable=False)  # Button text: "Thanks!", "Won't fix"
    message = Column(Text, nullable=False)  # Full reply message
    action = Column(String, nullable=False)  # "reply_only" | "reply_and_resolve"
    order = Column(Integer, default=0)
    
    created_at = Column(DateTime, server_default=func.now())
    
    # Relationships
    user = relationship("User", back_populates="quick_replies")
    
    def to_dict(self) -> dict:
        """Convert to dictionary for API responses."""
        return {
            "id": self.id,
            "user_id": self.user_id,
            "label": self.label,
            "message": self.message,
            "action": self.action,
            "order": self.order,
        }


# Default quick replies seeded for new users
DEFAULT_QUICK_REPLIES = [
    {"label": "Thanks, fixing!", "message": "Thanks for catching this! I'll fix it right away.", "action": "reply_only", "order": 0},
    {"label": "Good catch!", "message": "Good catch, this has been addressed. Thanks for the review!", "action": "reply_and_resolve", "order": 1},
    {"label": "Won't fix", "message": "Thanks for the suggestion. After consideration, I've decided to keep it as-is for now.", "action": "reply_and_resolve", "order": 2},
    {"label": "Need context", "message": "Could you provide more context on this? I want to make sure I understand the concern correctly.", "action": "reply_only", "order": 3},
]


class Task(Base):
    """Represents a PR comment that needs to be addressed."""
    
    __tablename__ = "tasks"
    
    id = Column(String, primary_key=True)  # Format: {repo}_{pr_id}_{comment_id}
    user_id = Column(String, ForeignKey("users.id"), nullable=True)  # Owner of this task
    
    # PR and comment info
    workspace = Column(String, nullable=False)  # Bitbucket workspace
    repo_slug = Column(String, nullable=False)
    pr_id = Column(Integer, nullable=False)
    pr_title = Column(String)
    pr_branch = Column(String)
    comment_id = Column(Integer, nullable=False)
    comment_author = Column(String)
    comment_content = Column(Text)
    comment_resolved = Column(Boolean, default=False)  # True if resolved in Bitbucket
    
    # Inline comment location (if applicable)
    file_path = Column(String, nullable=True)
    line_number = Column(Integer, nullable=True)
    code_context = Column(Text, nullable=True)  # Code snippet the comment is attached to
    
    # Task state
    status = Column(String, default=TaskStatus.TODO.value)
    action_type = Column(String, nullable=True)  # accept or reject
    ignored = Column(Boolean, default=False)  # True if user marked as "no action needed"
    
    # State history as JSON array: [{state, from_state, timestamp, trigger}]
    state_history = Column(JSON, default=list)
    
    # Proposed changes (JSON containing diff or rejection message)
    proposed_changes = Column(JSON, nullable=True)
    
    # After completion
    commit_hash = Column(String, nullable=True)
    
    # Timestamps
    created_at = Column(DateTime, server_default=func.now())
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())
    
    # Relationships
    user = relationship("User", back_populates="tasks")
    
    def record_state_change(self, new_state: str, trigger: Optional[str] = None) -> None:
        """
        Record a state transition in history and update the status.
        
        Args:
            new_state: The new status value (e.g., TaskStatus.IN_PROGRESS.value)
            trigger: What caused the transition (e.g., "accept", "reject", "approve", "sync")
        """
        history = list(self.state_history or [])
        history.append({
            "state": new_state,
            "from_state": self.status,
            "timestamp": datetime.now().isoformat(),
            "trigger": trigger,
        })
        self.state_history = history  # type: ignore[assignment]
        self.status = new_state  # type: ignore[assignment]
    
    def to_dict(self) -> dict:
        """Convert to dictionary for API responses."""
        return {
            "id": self.id,
            "user_id": self.user_id,
            "workspace": self.workspace,
            "repo_slug": self.repo_slug,
            "pr_id": self.pr_id,
            "pr_title": self.pr_title,
            "pr_branch": self.pr_branch,
            "comment_id": self.comment_id,
            "comment_author": self.comment_author,
            "comment_content": self.comment_content,
            "comment_resolved": self.comment_resolved or False,
            "file_path": self.file_path,
            "line_number": self.line_number,
            "code_context": self.code_context,
            "status": self.status,
            "action_type": self.action_type,
            "ignored": self.ignored or False,
            "state_history": self.state_history or [],
            "proposed_changes": self.proposed_changes,
            "commit_hash": self.commit_hash,
            "created_at": self.created_at.isoformat() if self.created_at else None,
            "updated_at": self.updated_at.isoformat() if self.updated_at else None,
        }
