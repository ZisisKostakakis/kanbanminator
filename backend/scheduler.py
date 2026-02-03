"""
Background sync scheduler for PR Kanban.

Handles automatic periodic syncing with Bitbucket.
"""

import asyncio
import logging
from datetime import datetime, timedelta
from typing import Optional, Callable, Awaitable

logger = logging.getLogger(__name__)


class SyncScheduler:
    """Background scheduler for periodic Bitbucket sync."""
    
    def __init__(self):
        self._task: Optional[asyncio.Task] = None
        self._enabled: bool = False
        self._interval_minutes: int = 5
        self._last_sync_time: Optional[datetime] = None
        self._next_sync_time: Optional[datetime] = None
        self._is_syncing: bool = False
        self._sync_callback: Optional[Callable[[], Awaitable[None]]] = None
    
    def set_sync_callback(self, callback: Callable[[], Awaitable[None]]) -> None:
        """Set the callback function to run on each sync."""
        self._sync_callback = callback
    
    @property
    def status(self) -> dict:
        """Get current scheduler status."""
        return {
            "sync_enabled": self._enabled,
            "sync_interval_minutes": self._interval_minutes,
            "last_sync_time": self._last_sync_time.isoformat() if self._last_sync_time else None,
            "next_sync_time": self._next_sync_time.isoformat() if self._next_sync_time else None,
            "is_syncing": self._is_syncing,
        }
    
    def update_last_sync(self) -> None:
        """Update last sync time (called after manual sync too)."""
        self._last_sync_time = datetime.now()
        if self._enabled:
            self._next_sync_time = self._last_sync_time + timedelta(minutes=self._interval_minutes)
    
    async def start(self, enabled: bool, interval_minutes: int) -> None:
        """Start or restart the scheduler with new settings."""
        # Stop existing task
        await self.stop()
        
        self._enabled = enabled
        self._interval_minutes = interval_minutes
        
        if not self._enabled:
            logger.info("Sync scheduler disabled")
            self._next_sync_time = None
            return
        
        logger.info(f"Starting sync scheduler with {interval_minutes} minute interval")
        self._next_sync_time = datetime.now() + timedelta(minutes=interval_minutes)
        self._task = asyncio.create_task(self._run_loop())
    
    async def stop(self) -> None:
        """Stop the scheduler."""
        if self._task:
            self._task.cancel()
            try:
                await self._task
            except asyncio.CancelledError:
                pass
            self._task = None
            logger.info("Sync scheduler stopped")
    
    async def _run_loop(self) -> None:
        """Main scheduler loop."""
        while self._enabled:
            try:
                # Wait for the interval
                await asyncio.sleep(self._interval_minutes * 60)
                
                # Run sync
                if self._sync_callback and not self._is_syncing:
                    self._is_syncing = True
                    try:
                        logger.info("Auto-sync triggered by scheduler")
                        await self._sync_callback()
                        self._last_sync_time = datetime.now()
                    except Exception as e:
                        logger.error(f"Auto-sync failed: {e}")
                    finally:
                        self._is_syncing = False
                
                # Update next sync time
                self._next_sync_time = datetime.now() + timedelta(minutes=self._interval_minutes)
                
            except asyncio.CancelledError:
                break
            except Exception as e:
                logger.error(f"Scheduler error: {e}")
                await asyncio.sleep(60)  # Wait before retry


# Global scheduler instance
sync_scheduler = SyncScheduler()


async def init_scheduler() -> None:
    """Initialize scheduler from settings."""
    from settings import get_setting
    
    enabled = get_setting("sync_enabled")
    interval = get_setting("sync_interval_minutes")
    
    await sync_scheduler.start(enabled, interval)


async def restart_scheduler() -> None:
    """Restart scheduler with current settings."""
    await init_scheduler()
