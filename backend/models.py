"""SQLAlchemy models for PR Kanban tasks."""

from datetime import datetime
from enum import Enum
from typing import Optional
import uuid

from sqlalchemy import Column, String, Integer, Text, DateTime, JSON, Boolean, ForeignKey
from sqlalchemy.orm import relationship, Session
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


def seed_demo_tasks(db: Session, user_id: str) -> None:
    """Seed realistic demo tasks for demo mode."""

    def _add_if_missing(task: Task) -> None:
        if not db.query(Task).filter(Task.id == task.id).first():
            db.add(task)

    demo_tasks = [
        # Fresh comment in TODO
        Task(
            id="demo_myapp_pr123_001",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="myapp",
            pr_id=123,
            pr_title="Add user profile validation",
            pr_branch="feature/user-profile",
            comment_id=1,
            comment_author="sarah_reviewer",
            comment_content="The email validation here looks incomplete. We should check for proper format and domain existence to prevent invalid emails from being stored.",
            comment_resolved=False,
            file_path="src/validation.py",
            line_number=42,
            code_context="def validate_email(email: str) -> bool:\n    return '@' in email",
            status=TaskStatus.TODO.value,
            action_type=None,
            state_history=[{
                "state": TaskStatus.TODO.value,
                "from_state": None,
                "timestamp": datetime.now().isoformat(),
                "trigger": "sync"
            }]
        ),

        # Task in progress (being processed by AI)
        Task(
            id="demo_myapp_pr124_002",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="myapp",
            pr_id=124,
            pr_title="Implement password reset flow",
            pr_branch="feature/password-reset",
            comment_id=2,
            comment_author="mike_security",
            comment_content="We need rate limiting on this endpoint to prevent brute force attacks. Add a 5 requests per hour limit per IP.",
            comment_resolved=False,
            file_path="src/api/auth.py",
            line_number=89,
            code_context="@app.post('/api/reset-password')\nasync def reset_password(email: str):\n    send_reset_email(email)\n    return {'status': 'ok'}",
            status=TaskStatus.IN_PROGRESS.value,
            action_type=ActionType.ACCEPT.value,
            state_history=[
                {
                    "state": TaskStatus.TODO.value,
                    "from_state": None,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "sync"
                },
                {
                    "state": TaskStatus.IN_PROGRESS.value,
                    "from_state": TaskStatus.TODO.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "accept"
                }
            ]
        ),

        # Task in review with code fix
        Task(
            id="demo_myapp_pr125_003",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="myapp",
            pr_id=125,
            pr_title="Fix SQL injection vulnerability",
            pr_branch="bugfix/sql-injection",
            comment_id=3,
            comment_author="alex_lead",
            comment_content="This is vulnerable to SQL injection. Please use parameterized queries instead of string concatenation.",
            comment_resolved=False,
            file_path="src/database/queries.py",
            line_number=156,
            code_context="def get_user(username: str):\n    query = f\"SELECT * FROM users WHERE username = '{username}'\"\n    return db.execute(query)",
            status=TaskStatus.REVIEW.value,
            action_type=ActionType.ACCEPT.value,
            proposed_changes={
                "type": "code_fix",
                "status": "ready",
                "diff": "--- a/src/database/queries.py\n+++ b/src/database/queries.py\n@@ -154,7 +154,8 @@ def get_user_by_id(user_id: int):\n \n def get_user(username: str):\n-    query = f\"SELECT * FROM users WHERE username = '{username}'\"\n-    return db.execute(query)\n+    query = \"SELECT * FROM users WHERE username = ?\"\n+    return db.execute(query, (username,))",
                "message": "Replaced string concatenation with parameterized query to prevent SQL injection.",
                "files_changed": ["src/database/queries.py"]
            },
            state_history=[
                {
                    "state": TaskStatus.TODO.value,
                    "from_state": None,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "sync"
                },
                {
                    "state": TaskStatus.IN_PROGRESS.value,
                    "from_state": TaskStatus.TODO.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "accept"
                },
                {
                    "state": TaskStatus.REVIEW.value,
                    "from_state": TaskStatus.IN_PROGRESS.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "agent_complete"
                }
            ]
        ),

        # Task in review with rejection draft
        Task(
            id="demo_myapp_pr126_004",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="myapp",
            pr_id=126,
            pr_title="Refactor user authentication",
            pr_branch="refactor/auth",
            comment_id=4,
            comment_author="jenny_pm",
            comment_content="Can we add a 'Remember me' checkbox to keep users logged in for 30 days instead of just 24 hours?",
            comment_resolved=False,
            file_path="src/components/LoginForm.tsx",
            line_number=78,
            code_context="const sessionDuration = 24 * 60 * 60; // 24 hours",
            status=TaskStatus.REVIEW.value,
            action_type=ActionType.REJECT.value,
            proposed_changes={
                "type": "rejection",
                "status": "ready",
                "draft_message": "Thanks for the suggestion! However, this is a security decision we made intentionally. Extended session durations increase the risk if a device is compromised. For now, we're sticking with the 24-hour limit, but users can always log in again seamlessly with OAuth. If there's a specific use case where this is causing friction, let's discuss it separately!"
            },
            state_history=[
                {
                    "state": TaskStatus.TODO.value,
                    "from_state": None,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "sync"
                },
                {
                    "state": TaskStatus.IN_PROGRESS.value,
                    "from_state": TaskStatus.TODO.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "reject"
                },
                {
                    "state": TaskStatus.REVIEW.value,
                    "from_state": TaskStatus.IN_PROGRESS.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "agent_complete"
                }
            ]
        ),

        # Completed task
        Task(
            id="demo_myapp_pr127_005",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="myapp",
            pr_id=127,
            pr_title="Add dark mode support",
            pr_branch="feature/dark-mode",
            comment_id=5,
            comment_author="chris_design",
            comment_content="The contrast ratio on these buttons is too low in dark mode. WCAG requires at least 4.5:1 for accessibility.",
            comment_resolved=True,
            file_path="src/styles/buttons.css",
            line_number=23,
            code_context=".btn-primary {\n  background: #667eea;\n  color: #e2e8f0;\n}",
            status=TaskStatus.DONE.value,
            action_type=ActionType.ACCEPT.value,
            commit_hash="abc123def456",
            proposed_changes={
                "type": "code_fix",
                "status": "ready",
                "diff": "--- a/src/styles/buttons.css\n+++ b/src/styles/buttons.css\n@@ -21,7 +21,7 @@\n \n .btn-primary {\n   background: #667eea;\n-  color: #e2e8f0;\n+  color: #ffffff;\n }",
                "message": "Updated button text color to white for better contrast ratio (7:1).",
                "files_changed": ["src/styles/buttons.css"]
            },
            state_history=[
                {
                    "state": TaskStatus.TODO.value,
                    "from_state": None,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "sync"
                },
                {
                    "state": TaskStatus.IN_PROGRESS.value,
                    "from_state": TaskStatus.TODO.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "accept"
                },
                {
                    "state": TaskStatus.REVIEW.value,
                    "from_state": TaskStatus.IN_PROGRESS.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "agent_complete"
                },
                {
                    "state": TaskStatus.DONE.value,
                    "from_state": TaskStatus.REVIEW.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "approve"
                }
            ]
        ),

        # Comment-only task (no resolve button)
        Task(
            id="demo_myapp_pr128_006",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="myapp",
            pr_id=128,
            pr_title="Update documentation",
            pr_branch="docs/api-guide",
            comment_id=6,
            comment_author="taylor_tech_writer",
            comment_content="Great work on the API docs! Just FYI, we should also add rate limiting info to the authentication section for completeness.",
            comment_resolved=False,
            file_path=None,
            line_number=None,
            code_context=None,
            status=TaskStatus.COMMENTS.value,
            action_type=None,
            state_history=[{
                "state": TaskStatus.COMMENTS.value,
                "from_state": None,
                "timestamp": datetime.now().isoformat(),
                "trigger": "sync"
            }]
        ),

        # Another TODO task
        Task(
            id="demo_backend_pr201_007",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="backend",
            pr_id=201,
            pr_title="Add webhook integration",
            pr_branch="feature/webhooks",
            comment_id=7,
            comment_author="jordan_ops",
            comment_content="We should add retry logic for webhook failures. Current implementation gives up after one attempt which isn't reliable for production.",
            comment_resolved=False,
            file_path="src/webhooks/sender.py",
            line_number=34,
            code_context="def send_webhook(url: str, payload: dict):\n    response = requests.post(url, json=payload)\n    return response.status_code == 200",
            status=TaskStatus.TODO.value,
            action_type=None,
            state_history=[{
                "state": TaskStatus.TODO.value,
                "from_state": None,
                "timestamp": datetime.now().isoformat(),
                "trigger": "sync"
            }]
        ),

        # Another completed task
        Task(
            id="demo_myapp_pr129_008",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="myapp",
            pr_id=129,
            pr_title="Improve error messages",
            pr_branch="feature/error-handling",
            comment_id=8,
            comment_author="pat_ux",
            comment_content="This error message is too technical for end users. Can we make it more user-friendly?",
            comment_resolved=True,
            file_path="src/utils/errors.py",
            line_number=67,
            code_context="raise ValueError('Invalid input: null reference exception in field validator')",
            status=TaskStatus.DONE.value,
            action_type=ActionType.ACCEPT.value,
            commit_hash="def789ghi012",
            proposed_changes={
                "type": "code_fix",
                "status": "ready",
                "diff": "--- a/src/utils/errors.py\n+++ b/src/utils/errors.py\n@@ -65,4 +65,4 @@ def validate_profile(data):\n     if not data.get('name'):\n-        raise ValueError('Invalid input: null reference exception in field validator')\n+        raise ValueError('Please enter your name to continue')",
                "message": "Simplified error message to be more user-friendly.",
                "files_changed": ["src/utils/errors.py"]
            },
            state_history=[
                {
                    "state": TaskStatus.TODO.value,
                    "from_state": None,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "sync"
                },
                {
                    "state": TaskStatus.IN_PROGRESS.value,
                    "from_state": TaskStatus.TODO.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "accept"
                },
                {
                    "state": TaskStatus.REVIEW.value,
                    "from_state": TaskStatus.IN_PROGRESS.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "agent_complete"
                },
                {
                    "state": TaskStatus.DONE.value,
                    "from_state": TaskStatus.REVIEW.value,
                    "timestamp": datetime.now().isoformat(),
                    "trigger": "approve"
                }
            ]
        ),

        # Third completed task
        Task(
            id="demo_myapp_pr130_009",
            user_id=user_id,
            workspace="demo-workspace",
            repo_slug="myapp",
            pr_id=130,
            pr_title="Optimize image loading performance",
            pr_branch="feature/image-optimization",
            comment_id=9,
            comment_author="raj_backend",
            comment_content="These images are being loaded synchronously which blocks page render. Please use lazy loading and add a loading placeholder.",
            comment_resolved=True,
            file_path="src/components/ImageGallery.tsx",
            line_number=14,
            code_context="<img src={photo.url} alt={photo.title} className=\"gallery-image\" />",
            status=TaskStatus.DONE.value,
            action_type=ActionType.ACCEPT.value,
            commit_hash="mno345pqr678",
            proposed_changes={
                "type": "code_fix",
                "status": "ready",
                "diff": "--- a/src/components/ImageGallery.tsx\n+++ b/src/components/ImageGallery.tsx\n@@ -12,4 +12,8 @@ export function ImageGallery({ photos }) {\n-  <img src={photo.url} alt={photo.title} className=\"gallery-image\" />\n+  <img\n+    src={photo.url}\n+    alt={photo.title}\n+    className=\"gallery-image\"\n+    loading=\"lazy\"\n+    placeholder=\"blur\"\n+  />",
                "message": "Added lazy loading to images to unblock initial page render.",
                "files_changed": ["src/components/ImageGallery.tsx"]
            },
            state_history=[
                {"state": TaskStatus.TODO.value, "from_state": None, "timestamp": datetime.now().isoformat(), "trigger": "sync"},
                {"state": TaskStatus.IN_PROGRESS.value, "from_state": TaskStatus.TODO.value, "timestamp": datetime.now().isoformat(), "trigger": "accept"},
                {"state": TaskStatus.REVIEW.value, "from_state": TaskStatus.IN_PROGRESS.value, "timestamp": datetime.now().isoformat(), "trigger": "agent_complete"},
                {"state": TaskStatus.DONE.value, "from_state": TaskStatus.REVIEW.value, "timestamp": datetime.now().isoformat(), "trigger": "approve"},
            ]
        ),
    ]

    for task in demo_tasks:
        _add_if_missing(task)

    db.commit()
