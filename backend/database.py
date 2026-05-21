"""Database configuration and session management."""

import os

from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker, declarative_base

DATABASE_URL = os.getenv("DATABASE_URL", "sqlite:///./pr_kanban.db")

engine = create_engine(DATABASE_URL, connect_args={"check_same_thread": False})
SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

Base = declarative_base()


def get_db():
    """Dependency for getting database sessions."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def _run_migrations():
    """Run manual database migrations for schema changes."""
    import os
    workspace = os.getenv("BITBUCKET_WORKSPACE", "")
    
    with engine.connect() as conn:
        # ===== Tasks table migrations =====
        result = conn.execute(text("PRAGMA table_info(tasks)"))
        task_columns = [row[1] for row in result.fetchall()]
        
        # Add comment_resolved column if missing
        if "comment_resolved" not in task_columns:
            conn.execute(text("ALTER TABLE tasks ADD COLUMN comment_resolved BOOLEAN DEFAULT 0"))
            conn.commit()
        
        # Add workspace column if missing
        if "workspace" not in task_columns:
            # Add workspace column with default value from environment
            conn.execute(text(f"ALTER TABLE tasks ADD COLUMN workspace VARCHAR DEFAULT '{workspace}'"))
            conn.commit()
        
        # Add state_history column if missing (JSON for tracking state transitions)
        if "state_history" not in task_columns:
            conn.execute(text("ALTER TABLE tasks ADD COLUMN state_history JSON DEFAULT '[]'"))
            conn.commit()
        
        # Add user_id column if missing (for multi-user support)
        if "user_id" not in task_columns:
            conn.execute(text("ALTER TABLE tasks ADD COLUMN user_id VARCHAR"))
            conn.commit()
        
        # Add code_context column if missing (for inline comment code snippets)
        if "code_context" not in task_columns:
            conn.execute(text("ALTER TABLE tasks ADD COLUMN code_context TEXT"))
            conn.commit()
        
        # Add ignored column if missing (for filtering out tasks that don't need action)
        if "ignored" not in task_columns:
            conn.execute(text("ALTER TABLE tasks ADD COLUMN ignored BOOLEAN DEFAULT 0"))
            conn.commit()
        
        # ===== Users table migrations =====
        result = conn.execute(text("PRAGMA table_info(users)"))
        user_columns = [row[1] for row in result.fetchall()]
        
        # Add Bitbucket OAuth token columns if missing
        if "bitbucket_access_token" not in user_columns:
            conn.execute(text("ALTER TABLE users ADD COLUMN bitbucket_access_token TEXT"))
            conn.commit()
        
        if "bitbucket_refresh_token" not in user_columns:
            conn.execute(text("ALTER TABLE users ADD COLUMN bitbucket_refresh_token TEXT"))
            conn.commit()
        
        if "bitbucket_token_expires_at" not in user_columns:
            conn.execute(text("ALTER TABLE users ADD COLUMN bitbucket_token_expires_at DATETIME"))
            conn.commit()
        
        if "bitbucket_account_id" not in user_columns:
            conn.execute(text("ALTER TABLE users ADD COLUMN bitbucket_account_id VARCHAR"))
            conn.commit()
        
        if "bitbucket_username" not in user_columns:
            conn.execute(text("ALTER TABLE users ADD COLUMN bitbucket_username VARCHAR"))
            conn.commit()


def init_db():
    """Initialize database tables."""
    from settings import Setting  # noqa: F401

    Base.metadata.create_all(bind=engine)
    _run_migrations()

    # Seed demo tasks in demo mode (import here to avoid circular imports)
    from settings import is_demo_mode
    if is_demo_mode():
        from models import seed_demo_tasks
        from auth import get_demo_user

        db = SessionLocal()
        try:
            demo_user = get_demo_user(db)
            seed_demo_tasks(db, demo_user.id)
        finally:
            db.close()
