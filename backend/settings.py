"""
Settings management for PR Kanban.

Stores application settings in SQLite with a key-value structure.
"""

from sqlalchemy import Column, String, Text, DateTime
from sqlalchemy.sql import func
from database import Base, SessionLocal
import json
import os
from typing import Any, Optional


class Setting(Base):
    """Key-value settings storage."""
    
    __tablename__ = "settings"
    
    key = Column(String, primary_key=True)
    value = Column(Text, nullable=False)  # JSON-encoded value
    updated_at = Column(DateTime, server_default=func.now(), onupdate=func.now())
    
    @classmethod
    def get(cls, key: str, default: Any = None) -> Any:
        """Get a setting value by key."""
        db = SessionLocal()
        try:
            setting = db.query(cls).filter(cls.key == key).first()
            if setting:
                return json.loads(setting.value)
            return default
        finally:
            db.close()
    
    @classmethod
    def set(cls, key: str, value: Any) -> None:
        """Set a setting value."""
        db = SessionLocal()
        try:
            setting = db.query(cls).filter(cls.key == key).first()
            json_value = json.dumps(value)
            if setting:
                setting.value = json_value
            else:
                setting = cls(key=key, value=json_value)
                db.add(setting)
            db.commit()
        finally:
            db.close()
    
    @classmethod
    def get_all(cls) -> dict[str, Any]:
        """Get all settings as a dictionary."""
        db = SessionLocal()
        try:
            settings = db.query(cls).all()
            return {s.key: json.loads(s.value) for s in settings}
        finally:
            db.close()


# Default settings
DEFAULT_SETTINGS = {
    "sync_enabled": False,
    "sync_interval_minutes": 5,
    "status_poll_interval_seconds": 30,
    "repositories": [],  # Empty means use env default
    "author_filter": "",  # Empty means use env default
    "collapsed_columns": [],
    "theme": "dark",
    "notifications_enabled": False,
}


def get_setting(key: str) -> Any:
    """Get a setting with fallback to default."""
    return Setting.get(key, DEFAULT_SETTINGS.get(key))


def set_setting(key: str, value: Any) -> None:
    """Set a setting value."""
    Setting.set(key, value)


def get_all_settings() -> dict[str, Any]:
    """Get all settings merged with defaults."""
    stored = Setting.get_all()
    result = DEFAULT_SETTINGS.copy()
    result.update(stored)
    return result


def update_settings(updates: dict[str, Any]) -> dict[str, Any]:
    """Update multiple settings at once."""
    for key, value in updates.items():
        if key in DEFAULT_SETTINGS:  # Only allow known settings
            Setting.set(key, value)
    return get_all_settings()


# Demo mode configuration
def is_demo_mode() -> bool:
    """Check if application is running in demo mode."""
    return os.getenv("DEMO_MODE", "").lower() in ("true", "1", "yes")
