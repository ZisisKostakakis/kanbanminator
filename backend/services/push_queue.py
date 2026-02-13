"""
Push Queue Service

Manages a queue of approved tasks that need to be pushed to remote repositories.
Processes tasks sequentially per (user, repo, branch) to avoid race conditions
and conflicts when multiple tasks targeting the same branch are approved concurrently.

Features:
- Sequential processing per branch to prevent conflicts
- Real-time status updates via WebSocket
- Automatic rebase on push conflicts
- Queue visibility and cancellation support
"""

import asyncio
import logging
from dataclasses import dataclass, field
from datetime import datetime
from enum import Enum
from typing import Optional, Callable, Any
from collections import defaultdict

logger = logging.getLogger(__name__)


class QueueItemStatus(Enum):
    """Status of a queued push task."""
    QUEUED = "queued"           # Waiting in queue
    PROCESSING = "processing"   # Currently being processed
    COMMITTING = "committing"   # Committing changes
    PUSHING = "pushing"         # Pushing to remote
    REBASING = "rebasing"       # Rebasing after conflict
    RESOLVING = "resolving"     # Resolving comment on Bitbucket
    COMPLETED = "completed"     # Successfully completed
    FAILED = "failed"           # Failed with error
    CANCELLED = "cancelled"     # Cancelled by user


@dataclass
class QueueItem:
    """Represents a task in the push queue."""
    task_id: str
    user_id: str
    repo_slug: str
    branch: str
    commit_message: Optional[str]
    action_type: str  # "accept" or "reject"
    status: QueueItemStatus = QueueItemStatus.QUEUED
    error: Optional[str] = None
    created_at: datetime = field(default_factory=datetime.now)
    started_at: Optional[datetime] = None
    completed_at: Optional[datetime] = None
    position: int = 0  # Position in queue (0 = currently processing)
    commit_hash: Optional[str] = None
    
    def to_dict(self) -> dict:
        """Convert to dictionary for JSON serialization."""
        return {
            "task_id": self.task_id,
            "user_id": self.user_id,
            "repo_slug": self.repo_slug,
            "branch": self.branch,
            "commit_message": self.commit_message,
            "action_type": self.action_type,
            "status": self.status.value,
            "error": self.error,
            "created_at": self.created_at.isoformat(),
            "started_at": self.started_at.isoformat() if self.started_at else None,
            "completed_at": self.completed_at.isoformat() if self.completed_at else None,
            "position": self.position,
            "commit_hash": self.commit_hash,
        }


class PushQueueService:
    """
    Service for managing the push queue.
    
    Tasks are queued by (user_id, repo_slug, branch) and processed sequentially
    within each queue to prevent race conditions and push conflicts.
    
    Usage:
        queue_service = PushQueueService()
        queue_service.set_broadcast_callback(broadcast_update)
        await queue_service.start()
        
        # Add task to queue
        position = await queue_service.enqueue(
            task_id="task123",
            user_id="user456",
            repo_slug="my-repo",
            branch="feature/my-branch",
            commit_message="Fix issue",
            action_type="accept",
        )
        
        # Check queue status
        status = queue_service.get_queue_status("user456")
    """
    
    _instance: Optional["PushQueueService"] = None
    
    def __init__(self):
        # Queue of items per (user_id, repo_slug, branch)
        self._queues: dict[str, asyncio.Queue[QueueItem]] = defaultdict(asyncio.Queue)
        
        # Track all items by task_id for status lookup
        self._items: dict[str, QueueItem] = {}
        
        # Currently processing items per queue key
        self._processing: dict[str, QueueItem] = {}
        
        # Worker tasks per queue key
        self._workers: dict[str, asyncio.Task] = {}
        
        # Lock for thread-safe queue operations
        self._lock = asyncio.Lock()
        
        # Callback for broadcasting updates
        self._broadcast_callback: Optional[Callable] = None
        
        # Process callback (injected from main.py to avoid circular imports)
        self._process_callback: Optional[Callable] = None
        
        # Running flag
        self._running = False
    
    @classmethod
    def get_instance(cls) -> "PushQueueService":
        """Get the singleton instance of PushQueueService."""
        if cls._instance is None:
            cls._instance = cls()
        return cls._instance
    
    def set_broadcast_callback(self, callback: Callable) -> None:
        """Set the callback for broadcasting updates via WebSocket."""
        self._broadcast_callback = callback
    
    def set_process_callback(self, callback: Callable) -> None:
        """
        Set the callback for processing approved tasks.
        
        The callback should have signature:
            async def process(task_id: str, commit_message: str, status_callback: Callable) -> dict
        """
        self._process_callback = callback
    
    async def start(self) -> None:
        """Start the queue service."""
        self._running = True
        logger.info("Push queue service started")
    
    async def stop(self) -> None:
        """Stop the queue service and cancel all workers."""
        self._running = False
        
        # Cancel all worker tasks
        for worker in self._workers.values():
            worker.cancel()
        
        # Wait for workers to finish
        if self._workers:
            await asyncio.gather(*self._workers.values(), return_exceptions=True)
        
        self._workers.clear()
        logger.info("Push queue service stopped")
    
    def _get_queue_key(self, user_id: str, repo_slug: str, branch: str) -> str:
        """Generate a unique key for a queue."""
        return f"{user_id}:{repo_slug}:{branch}"
    
    async def _broadcast(self, event_type: str, data: dict) -> None:
        """Broadcast an event via WebSocket."""
        if self._broadcast_callback:
            try:
                await self._broadcast_callback(event_type, data)
            except Exception as e:
                logger.warning(f"Failed to broadcast {event_type}: {e}")
    
    async def _update_item_status(
        self, 
        item: QueueItem, 
        status: QueueItemStatus,
        error: Optional[str] = None,
        commit_hash: Optional[str] = None,
    ) -> None:
        """Update item status and broadcast the change."""
        item.status = status
        if error:
            item.error = error
        if commit_hash:
            item.commit_hash = commit_hash
        
        if status == QueueItemStatus.PROCESSING:
            item.started_at = datetime.now()
        elif status in (QueueItemStatus.COMPLETED, QueueItemStatus.FAILED, QueueItemStatus.CANCELLED):
            item.completed_at = datetime.now()
        
        await self._broadcast("push_queue_update", {
            "type": "item_status",
            "item": item.to_dict(),
        })
    
    async def _update_positions(self, queue_key: str) -> None:
        """Update positions for all items in a queue."""
        async with self._lock:
            position = 0
            
            # Currently processing item is at position 0
            if queue_key in self._processing:
                self._processing[queue_key].position = 0
                position = 1
            
            # Items in queue get positions 1, 2, 3, ...
            # Note: We can't iterate a Queue directly, so we track positions separately
            # This will be updated when items are dequeued
    
    async def enqueue(
        self,
        task_id: str,
        user_id: str,
        repo_slug: str,
        branch: str,
        commit_message: Optional[str],
        action_type: str,
    ) -> int:
        """
        Add a task to the push queue.
        
        Args:
            task_id: Unique task identifier
            user_id: User who approved the task
            repo_slug: Repository slug
            branch: Target branch
            commit_message: Commit message (for accept) or None
            action_type: "accept" or "reject"
            
        Returns:
            Position in queue (0 if processing immediately, 1+ if queued)
        """
        queue_key = self._get_queue_key(user_id, repo_slug, branch)
        
        async with self._lock:
            # Check if task is already in queue
            if task_id in self._items:
                existing = self._items[task_id]
                if existing.status in (QueueItemStatus.QUEUED, QueueItemStatus.PROCESSING):
                    logger.warning(f"Task {task_id} is already in queue")
                    return existing.position
            
            # Calculate position
            queue = self._queues[queue_key]
            position = queue.qsize()
            if queue_key in self._processing:
                position += 1
            
            # Create queue item
            item = QueueItem(
                task_id=task_id,
                user_id=user_id,
                repo_slug=repo_slug,
                branch=branch,
                commit_message=commit_message,
                action_type=action_type,
                position=position,
            )
            
            # Add to queue
            self._items[task_id] = item
            await queue.put(item)
            
            logger.info(f"Enqueued task {task_id} for {repo_slug}@{branch} at position {position}")
        
        # Broadcast queue update
        await self._broadcast("push_queue_update", {
            "type": "item_queued",
            "item": item.to_dict(),
            "queue_key": queue_key,
            "queue_size": position + 1,
        })
        
        # Ensure worker is running for this queue
        await self._ensure_worker(queue_key)
        
        return position
    
    async def _ensure_worker(self, queue_key: str) -> None:
        """Ensure a worker task exists for the queue."""
        if queue_key not in self._workers or self._workers[queue_key].done():
            self._workers[queue_key] = asyncio.create_task(
                self._process_queue(queue_key)
            )
            logger.info(f"Started worker for queue {queue_key}")
    
    async def _process_queue(self, queue_key: str) -> None:
        """Worker task that processes items in a queue sequentially."""
        queue = self._queues[queue_key]
        
        while self._running:
            try:
                # Wait for next item (with timeout to check running flag)
                try:
                    item = await asyncio.wait_for(queue.get(), timeout=5.0)
                except asyncio.TimeoutError:
                    # Check if queue is empty and no more items expected
                    if queue.empty() and queue_key not in self._processing:
                        logger.debug(f"Queue {queue_key} idle, worker sleeping...")
                    continue
                
                # Skip cancelled items
                if item.status == QueueItemStatus.CANCELLED:
                    queue.task_done()
                    continue
                
                # Mark as processing
                async with self._lock:
                    self._processing[queue_key] = item
                
                await self._update_item_status(item, QueueItemStatus.PROCESSING)
                
                # Process the item
                try:
                    await self._process_item(item)
                except Exception as e:
                    logger.error(f"Failed to process task {item.task_id}: {e}", exc_info=True)
                    await self._update_item_status(item, QueueItemStatus.FAILED, error=str(e))
                
                # Remove from processing
                async with self._lock:
                    if queue_key in self._processing:
                        del self._processing[queue_key]
                
                queue.task_done()
                
                # Update positions for remaining items
                await self._broadcast_queue_positions(queue_key)
                
            except asyncio.CancelledError:
                logger.info(f"Worker for {queue_key} cancelled")
                break
            except Exception as e:
                logger.error(f"Error in queue worker for {queue_key}: {e}", exc_info=True)
                await asyncio.sleep(1)  # Prevent tight loop on errors
        
        logger.info(f"Worker for {queue_key} stopped")
    
    async def _process_item(self, item: QueueItem) -> None:
        """Process a single queue item."""
        from settings import is_demo_mode

        if not self._process_callback:
            raise RuntimeError("Process callback not set")

        # Demo mode: simulate instant processing
        if is_demo_mode():
            await self._update_item_status(item, QueueItemStatus.COMMITTING)
            await asyncio.sleep(0.5)
            await self._update_item_status(item, QueueItemStatus.RESOLVING)
            await asyncio.sleep(0.3)
            await self._update_item_status(
                item,
                QueueItemStatus.COMPLETED,
                commit_hash="demo_commit_" + item.task_id[-8:],
            )
            return

        # Status callback for granular updates
        async def status_callback(status: str, **kwargs):
            status_map = {
                "committing": QueueItemStatus.COMMITTING,
                "pushing": QueueItemStatus.PUSHING,
                "rebasing": QueueItemStatus.REBASING,
                "resolving": QueueItemStatus.RESOLVING,
            }
            if status in status_map:
                await self._update_item_status(item, status_map[status], **kwargs)

        # Call the process callback
        result = await self._process_callback(
            item.task_id,
            item.commit_message,
            status_callback,
        )
        
        if result.get("error"):
            await self._update_item_status(
                item, 
                QueueItemStatus.FAILED, 
                error=result.get("error"),
            )
        else:
            await self._update_item_status(
                item, 
                QueueItemStatus.COMPLETED,
                commit_hash=result.get("commit_hash"),
            )
    
    async def _broadcast_queue_positions(self, queue_key: str) -> None:
        """Broadcast updated positions for all items in a queue."""
        async with self._lock:
            position = 0
            if queue_key in self._processing:
                position = 1
            
            # Get pending count
            queue = self._queues[queue_key]
            pending = queue.qsize()
        
        await self._broadcast("push_queue_update", {
            "type": "queue_positions",
            "queue_key": queue_key,
            "pending_count": pending,
            "has_active": queue_key in self._processing,
        })
    
    async def cancel(self, task_id: str) -> bool:
        """
        Cancel a queued task.
        
        Only works for tasks that are still queued (not processing).
        
        Args:
            task_id: Task ID to cancel
            
        Returns:
            True if cancelled, False if not found or already processing
        """
        async with self._lock:
            if task_id not in self._items:
                return False
            
            item = self._items[task_id]
            
            # Can't cancel if already processing or completed
            if item.status != QueueItemStatus.QUEUED:
                logger.warning(f"Cannot cancel task {task_id}: status is {item.status.value}")
                return False
            
            item.status = QueueItemStatus.CANCELLED
            item.completed_at = datetime.now()
        
        await self._broadcast("push_queue_update", {
            "type": "item_cancelled",
            "task_id": task_id,
        })
        
        logger.info(f"Cancelled queued task {task_id}")
        return True
    
    def get_item_status(self, task_id: str) -> Optional[dict]:
        """Get the status of a specific task in the queue."""
        if task_id in self._items:
            return self._items[task_id].to_dict()
        return None
    
    def get_queue_status(self, user_id: Optional[str] = None) -> dict:
        """
        Get the status of all queues.
        
        Args:
            user_id: Optional user ID to filter by
            
        Returns:
            Dict with queue statistics and items
        """
        items = []
        queues_info = {}
        
        for task_id, item in self._items.items():
            if user_id and item.user_id != user_id:
                continue
            
            if item.status in (QueueItemStatus.QUEUED, QueueItemStatus.PROCESSING,
                              QueueItemStatus.COMMITTING, QueueItemStatus.PUSHING,
                              QueueItemStatus.REBASING, QueueItemStatus.RESOLVING):
                items.append(item.to_dict())
                
                queue_key = self._get_queue_key(item.user_id, item.repo_slug, item.branch)
                if queue_key not in queues_info:
                    queues_info[queue_key] = {
                        "repo_slug": item.repo_slug,
                        "branch": item.branch,
                        "pending": 0,
                        "processing": False,
                    }
                
                if item.status == QueueItemStatus.QUEUED:
                    queues_info[queue_key]["pending"] += 1
                else:
                    queues_info[queue_key]["processing"] = True
        
        return {
            "queues": list(queues_info.values()),
            "items": items,
            "total_pending": sum(q["pending"] for q in queues_info.values()),
            "total_processing": sum(1 for q in queues_info.values() if q["processing"]),
        }
    
    def get_queue_for_branch(self, user_id: str, repo_slug: str, branch: str) -> list[dict]:
        """Get all items in a specific branch queue."""
        queue_key = self._get_queue_key(user_id, repo_slug, branch)
        items = []
        
        for item in self._items.values():
            item_key = self._get_queue_key(item.user_id, item.repo_slug, item.branch)
            if item_key == queue_key:
                if item.status in (QueueItemStatus.QUEUED, QueueItemStatus.PROCESSING,
                                  QueueItemStatus.COMMITTING, QueueItemStatus.PUSHING,
                                  QueueItemStatus.REBASING, QueueItemStatus.RESOLVING):
                    items.append(item.to_dict())
        
        return sorted(items, key=lambda x: x["position"])
    
    def cleanup_old_items(self, max_age_hours: int = 24) -> int:
        """
        Remove completed/failed/cancelled items older than max_age_hours.
        
        Returns:
            Number of items cleaned up
        """
        cutoff = datetime.now().timestamp() - float(max_age_hours * 3600)
        to_remove = []
        
        for task_id, item in self._items.items():
            if item.status in (QueueItemStatus.COMPLETED, QueueItemStatus.FAILED, 
                              QueueItemStatus.CANCELLED):
                if item.completed_at and item.completed_at.timestamp() < cutoff:
                    to_remove.append(task_id)
        
        for task_id in to_remove:
            del self._items[task_id]
        
        if to_remove:
            logger.info(f"Cleaned up {len(to_remove)} old queue items")
        
        return len(to_remove)


# Singleton instance
push_queue = PushQueueService.get_instance()
