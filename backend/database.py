"""Database configuration and session management."""

from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker, declarative_base

DATABASE_URL = "sqlite:///./pr_kanban.db"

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
        # Check existing columns
        result = conn.execute(text("PRAGMA table_info(tasks)"))
        columns = [row[1] for row in result.fetchall()]
        
        # Add comment_resolved column if missing
        if "comment_resolved" not in columns:
            conn.execute(text("ALTER TABLE tasks ADD COLUMN comment_resolved BOOLEAN DEFAULT 0"))
            conn.commit()
        
        # Add workspace column if missing
        if "workspace" not in columns:
            # Add workspace column with default value from environment
            conn.execute(text(f"ALTER TABLE tasks ADD COLUMN workspace VARCHAR DEFAULT '{workspace}'"))
            conn.commit()
        
        # Add state_history column if missing (JSON for tracking state transitions)
        if "state_history" not in columns:
            conn.execute(text("ALTER TABLE tasks ADD COLUMN state_history JSON DEFAULT '[]'"))
            conn.commit()
        
        # Add user_id column if missing (for multi-user support)
        if "user_id" not in columns:
            conn.execute(text("ALTER TABLE tasks ADD COLUMN user_id VARCHAR"))
            conn.commit()


def init_db():
    """Initialize database tables."""
    # Import settings to ensure the table is created
    from settings import Setting  # noqa: F401
    Base.metadata.create_all(bind=engine)
    _run_migrations()
