"""
Bitbucket Sync Service

Fetches unresolved PR comments from Bitbucket using the existing MCP server tools.
This service reuses the Bitbucket MCP server's functionality via direct API calls.

Supports two authentication modes:
1. Per-user OAuth tokens (for multi-tenant deployment)
2. Legacy app password via environment variables (for backward compatibility)
"""

import os
import json
import logging
from typing import Optional, Any, TYPE_CHECKING
from datetime import datetime, timedelta
from collections import defaultdict
from dataclasses import dataclass, field
import httpx
from dotenv import load_dotenv

if TYPE_CHECKING:
    from sqlalchemy.orm import Session
    from models import User

load_dotenv()

# Configure logging
logger = logging.getLogger(__name__)
logging.basicConfig(level=logging.INFO, format='%(asctime)s - %(name)s - %(levelname)s - %(message)s')

# Legacy Bitbucket API credentials (used when no user is provided)
# These are used for backward compatibility and service-level operations
LEGACY_USERNAME = os.getenv("BITBUCKET_USERNAME") or "x-token-auth"
LEGACY_PASSWORD = os.getenv("BITBUCKET_APP_PASSWORD")
WORKSPACE = os.getenv("BITBUCKET_WORKSPACE")
BASE_URL = "https://api.bitbucket.org/2.0"

# Filter PRs by author - set to your Bitbucket account ID or display name
# This ensures only your PRs are synced
PR_AUTHOR_FILTER = os.getenv("BITBUCKET_PR_AUTHOR")

# Repositories to monitor
# Can be overridden via BITBUCKET_REPOSITORIES env var (comma-separated list)
# Example: BITBUCKET_REPOSITORIES=service-a,service-d,service-e
DEFAULT_REPOSITORIES = [
    "service-a",
    "service-d",
    "service-e",
]

def get_repositories() -> list[str]:
    """Get the list of repositories to monitor."""
    env_repos = os.getenv("BITBUCKET_REPOSITORIES")
    if env_repos:
        repos = [r.strip() for r in env_repos.split(",") if r.strip()]
        logger.info(f"Using repositories from BITBUCKET_REPOSITORIES: {repos}")
        return repos
    logger.info(f"Using default repositories: {DEFAULT_REPOSITORIES}")
    return DEFAULT_REPOSITORIES

# Initialize repositories list
REPOSITORIES = get_repositories()


@dataclass
class APICallRecord:
    """Record of a single API call."""
    endpoint: str
    category: str
    for_author: bool  # True if this call was for author's PRs
    timestamp: datetime
    success: bool
    pages: int = 1  # Number of pages fetched (for paginated requests)


class APIStats:
    """
    Tracks API call statistics for the Bitbucket service.
    
    Categories:
    - list_prs: Listing open PRs (per repo)
    - pr_details: Getting details for a specific PR
    - pr_comments: Getting comments for a PR
    - check_conflicts: Checking merge conflicts (diffstat)
    - build_statuses: Getting build/pipeline statuses
    - comment_resolution: Checking comment resolution status
    """
    
    def __init__(self):
        self.calls: list[APICallRecord] = []
        self.started_at: datetime = datetime.now()
    
    def record(
        self, 
        endpoint: str, 
        category: str, 
        for_author: bool = False,
        success: bool = True,
        pages: int = 1
    ):
        """Record an API call."""
        self.calls.append(APICallRecord(
            endpoint=endpoint,
            category=category,
            for_author=for_author,
            timestamp=datetime.now(),
            success=success,
            pages=pages,
        ))
    
    def get_summary(self) -> dict:
        """Get a summary of API call statistics."""
        total_calls = len(self.calls)
        total_pages = sum(c.pages for c in self.calls)
        
        # Calls for author vs all
        author_calls = [c for c in self.calls if c.for_author]
        other_calls = [c for c in self.calls if not c.for_author]
        
        # By category
        by_category: dict[str, dict] = defaultdict(lambda: {"total": 0, "for_author": 0, "pages": 0})
        for call in self.calls:
            by_category[call.category]["total"] += 1
            by_category[call.category]["pages"] += call.pages
            if call.for_author:
                by_category[call.category]["for_author"] += 1
        
        # Success/failure
        successful = sum(1 for c in self.calls if c.success)
        failed = total_calls - successful
        
        # Time range
        if self.calls:
            first_call = min(c.timestamp for c in self.calls)
            last_call = max(c.timestamp for c in self.calls)
        else:
            first_call = last_call = None
        
        return {
            "total_api_calls": total_calls,
            "total_pages_fetched": total_pages,
            "calls_for_author": len(author_calls),
            "calls_for_others": len(other_calls),
            "author_filter": PR_AUTHOR_FILTER,
            "successful": successful,
            "failed": failed,
            "by_category": dict(by_category),
            "tracking_since": self.started_at.isoformat(),
            "first_call": first_call.isoformat() if first_call else None,
            "last_call": last_call.isoformat() if last_call else None,
            "recent_calls": [
                {
                    "category": c.category,
                    "for_author": c.for_author,
                    "endpoint": c.endpoint[:80] + "..." if len(c.endpoint) > 80 else c.endpoint,
                    "timestamp": c.timestamp.isoformat(),
                }
                for c in self.calls[-20:]  # Last 20 calls
            ],
        }
    
    def reset(self):
        """Reset all statistics."""
        self.calls = []
        self.started_at = datetime.now()


# Global stats instance - shared across all service instances
api_stats = APIStats()


@dataclass
class CachedResponse:
    """A cached API response with expiration time."""
    data: Any
    expires_at: datetime
    
    def is_expired(self) -> bool:
        """Check if the cached response has expired."""
        return datetime.now() >= self.expires_at


class ResponseCache:
    """
    TTL-based in-memory cache for API responses.
    
    Reduces API calls by caching responses that don't change frequently.
    Default TTL is 30 seconds - suitable for PR lists, build statuses, etc.
    """
    
    def __init__(self, ttl_seconds: int = 30):
        self._cache: dict[str, CachedResponse] = {}
        self._ttl = ttl_seconds
    
    def get(self, key: str) -> Any:
        """
        Get a cached value if it exists and hasn't expired.
        Returns None if not found or expired.
        """
        if key not in self._cache:
            return None
        
        cached = self._cache[key]
        if cached.is_expired():
            del self._cache[key]
            return None
        
        logger.debug(f"Cache HIT for key: {key}")
        return cached.data
    
    def set(self, key: str, data: Any, ttl_override: int = None) -> None:
        """Store a value in the cache with TTL."""
        ttl = ttl_override if ttl_override is not None else self._ttl
        expires_at = datetime.now() + timedelta(seconds=ttl)
        self._cache[key] = CachedResponse(data=data, expires_at=expires_at)
        logger.debug(f"Cache SET for key: {key} (expires in {ttl}s)")
    
    def invalidate(self, key: str) -> None:
        """Remove a specific key from the cache."""
        if key in self._cache:
            del self._cache[key]
            logger.debug(f"Cache INVALIDATED for key: {key}")
    
    def invalidate_pattern(self, pattern: str) -> int:
        """Remove all keys matching a pattern (simple substring match)."""
        keys_to_remove = [k for k in self._cache if pattern in k]
        for key in keys_to_remove:
            del self._cache[key]
        if keys_to_remove:
            logger.debug(f"Cache INVALIDATED {len(keys_to_remove)} keys matching: {pattern}")
        return len(keys_to_remove)
    
    def clear(self) -> None:
        """Clear all cached entries."""
        count = len(self._cache)
        self._cache.clear()
        logger.debug(f"Cache CLEARED ({count} entries)")
    
    def stats(self) -> dict:
        """Get cache statistics."""
        now = datetime.now()
        valid_count = sum(1 for c in self._cache.values() if not c.is_expired())
        expired_count = len(self._cache) - valid_count
        return {
            "total_entries": len(self._cache),
            "valid_entries": valid_count,
            "expired_entries": expired_count,
            "ttl_seconds": self._ttl,
        }


# Global cache instance - shared across all service instances
response_cache = ResponseCache(ttl_seconds=30)


class BitbucketSyncService:
    """
    Service to sync PR comments from Bitbucket.
    
    Supports two authentication modes:
    1. Per-user OAuth tokens: Pass user and db to constructor
    2. Legacy app password: No arguments (uses environment variables)
    """
    
    def __init__(
        self, 
        user: Optional["User"] = None, 
        db: Optional["Session"] = None,
    ):
        """
        Initialize the Bitbucket sync service.
        
        Args:
            user: Optional User model with Bitbucket OAuth tokens
            db: Optional database session for token refresh
        """
        self.user = user
        self.db = db
        self.workspace = WORKSPACE
        self._oauth_token: Optional[str] = None  # Cached OAuth token
        
        # Track context for stats (set by calling methods)
        self._current_category: str = "unknown"
        self._current_for_author: bool = False
    
    async def _get_auth_headers(self) -> dict:
        """
        Get authentication headers for API requests.
        
        Uses OAuth Bearer token if user is provided and has valid tokens,
        otherwise falls back to legacy Basic Auth with app password.
        """
        if self.user and self.db:
            # Try to use per-user OAuth token
            if not self._oauth_token:
                from services.bitbucket_auth import get_valid_access_token
                self._oauth_token = await get_valid_access_token(self.db, self.user)
            
            if self._oauth_token:
                return {"Authorization": f"Bearer {self._oauth_token}"}
            # Fall through to legacy auth if no OAuth token
            elif LEGACY_PASSWORD:
                logger.debug("User has no OAuth token, falling back to legacy app password")
                return {}
            else:
                raise ValueError("User has no valid Bitbucket connection and no legacy app password configured")
        else:
            # Legacy mode: no headers needed, use auth tuple in requests
            return {}
    
    def _get_legacy_auth(self) -> Optional[tuple]:
        """Get legacy Basic Auth tuple if no OAuth token is available."""
        # Use legacy auth if: no user provided, OR user has no OAuth token
        if self.user and self.db and self._oauth_token:
            return None  # Use OAuth headers instead
        if LEGACY_PASSWORD:
            return (LEGACY_USERNAME, LEGACY_PASSWORD)
        return None
    
    async def _api_request(
        self, 
        endpoint: str, 
        category: Optional[str] = None,
        for_author: Optional[bool] = None,
        method: str = "GET",
        json_data: Optional[dict] = None,
    ) -> dict:
        """Make authenticated request to Bitbucket API."""
        url = f"{BASE_URL}{endpoint}"
        cat = category or self._current_category
        is_author = for_author if for_author is not None else self._current_for_author
        
        # Get auth method
        headers = await self._get_auth_headers()
        auth = self._get_legacy_auth()
        
        async with httpx.AsyncClient() as client:
            if method == "GET":
                resp = await client.get(url, headers=headers, auth=auth)
            elif method == "POST":
                resp = await client.post(url, headers=headers, auth=auth, json=json_data)
            elif method == "PUT":
                resp = await client.put(url, headers=headers, auth=auth, json=json_data)
            elif method == "DELETE":
                resp = await client.delete(url, headers=headers, auth=auth)
            else:
                raise ValueError(f"Unsupported HTTP method: {method}")
            
            success = resp.status_code < 400
            
            # Record the API call
            api_stats.record(
                endpoint=endpoint,
                category=cat,
                for_author=is_author,
                success=success,
                pages=1,
            )
            
            if not success:
                logger.warning(f"API request failed: {endpoint} - HTTP {resp.status_code}")
                return {"error": f"HTTP {resp.status_code}", "details": resp.text}
            
            # Handle empty responses (204 No Content, etc.)
            if resp.status_code == 204 or not resp.content:
                return {"success": True}
            
            return resp.json()
    
    async def _api_request_paginated(
        self, 
        endpoint: str, 
        max_pages: int = 10,
        category: Optional[str] = None,
        for_author: Optional[bool] = None,
    ) -> list:
        """Fetch all pages of a paginated endpoint."""
        all_values = []
        url = f"{BASE_URL}{endpoint}"
        page_count = 0
        cat = category or self._current_category
        is_author = for_author if for_author is not None else self._current_for_author
        
        # Get auth method
        headers = await self._get_auth_headers()
        auth = self._get_legacy_auth()
        
        async with httpx.AsyncClient() as client:
            while url and page_count < max_pages:
                resp = await client.get(url, headers=headers, auth=auth)
                if resp.status_code >= 400:
                    # Record failed call
                    api_stats.record(
                        endpoint=endpoint,
                        category=cat,
                        for_author=is_author,
                        success=False,
                        pages=page_count,
                    )
                    break
                data = resp.json()
                all_values.extend(data.get("values", []))
                url = data.get("next")
                page_count += 1
        
        # Record successful paginated call with total pages
        if page_count > 0:
            api_stats.record(
                endpoint=endpoint,
                category=cat,
                for_author=is_author,
                success=True,
                pages=page_count,
            )
        
        return all_values
    
    async def _fetch_repo_prs_cached(self, repo_slug: str) -> list[dict]:
        """
        Fetch all open PRs for a repository with caching.
        Returns the raw PR data with full branch info.
        """
        cache_key = f"list_prs:{self.workspace}:{repo_slug}"
        
        # Check cache first
        cached = response_cache.get(cache_key)
        if cached is not None:
            logger.debug(f"Using cached PR list for {repo_slug}")
            return cached
        
        # Fetch from API
        endpoint = f"/repositories/{self.workspace}/{repo_slug}/pullrequests?state=OPEN"
        result = await self._api_request(endpoint, category="list_prs", for_author=False)
        
        if "error" in result:
            return []
        
        prs = result.get("values", [])
        
        # Cache the result
        response_cache.set(cache_key, prs)
        
        return prs
    
    def _is_authored_by_user(self, pr: dict, author_filter: Optional[str] = None) -> bool:
        """Check if a PR is authored by the configured user."""
        author_to_match = author_filter or PR_AUTHOR_FILTER
        if not author_to_match:
            return True  # No filter means all PRs are "authored by user"
        
        author_display = pr["author"]["display_name"]
        author_account_id = pr["author"].get("account_id", "")
        author_nickname = pr["author"].get("nickname", "")
        
        return any(
            author_to_match.lower() in val.lower() 
            for val in [author_display, author_account_id, author_nickname] if val
        )
    
    async def get_open_prs(self, repo_slug: str, author_filter: Optional[str] = None) -> list[dict]:
        """Get all open PRs for a repository, optionally filtered by author."""
        # Use cached fetch
        all_prs = await self._fetch_repo_prs_cached(repo_slug)
        
        author_to_match = author_filter or PR_AUTHOR_FILTER
        
        prs = []
        for pr in all_prs:
            # Filter by author if configured
            if author_to_match and not self._is_authored_by_user(pr, author_to_match):
                logger.debug(f"Skipping PR #{pr['id']} - author doesn't match filter '{author_to_match}'")
                continue
            
            prs.append({
                "id": pr["id"],
                "title": pr["title"],
                "source_branch": pr["source"]["branch"]["name"],
                "destination_branch": pr["destination"]["branch"]["name"],
                "author": pr["author"]["display_name"],
            })
        return prs
    
    async def get_unresolved_comments(
        self, 
        repo_slug: str, 
        pr_id: int, 
        for_author: bool = True,
        return_resolved_ids: bool = False
    ) -> tuple[list[dict], set[int]] | list[dict]:
        """
        Get all unresolved comments for a PR, including reply threads.
        
        Args:
            repo_slug: Repository slug
            pr_id: Pull request ID
            for_author: Whether this is for the author's PR (for stats)
            return_resolved_ids: If True, also returns set of resolved comment IDs
            
        Returns:
            If return_resolved_ids is True: (unresolved_comments, resolved_comment_ids)
            Otherwise: unresolved_comments
        """
        endpoint = f"/repositories/{self.workspace}/{repo_slug}/pullrequests/{pr_id}/comments"
        all_comments = await self._api_request_paginated(endpoint, category="pr_comments", for_author=for_author)
        
        # Build a map of comment_id -> comment for threading
        comment_map = {}
        for c in all_comments:
            if not c.get("deleted"):
                comment_map[c["id"]] = c
        
        # Collect resolved comment IDs (top-level only, not replies)
        resolved_ids: set[int] = set()
        for c in all_comments:
            if c.get("deleted"):
                continue
            if c.get("parent"):  # Skip replies
                continue
            if c.get("resolution") is not None:
                resolved_ids.add(c["id"])
        
        # Build reply threads: parent_id -> list of replies
        replies_by_parent = {}
        for c in all_comments:
            if c.get("deleted"):
                continue
            parent = c.get("parent")
            if parent:
                parent_id = parent.get("id")
                if parent_id not in replies_by_parent:
                    replies_by_parent[parent_id] = []
                replies_by_parent[parent_id].append(c)
        
        # Sort replies by created_on
        for parent_id in replies_by_parent:
            replies_by_parent[parent_id].sort(key=lambda x: x.get("created_on", ""))
        
        # Patterns to exclude from syncing (automated bot comments, etc.)
        EXCLUDE_PATTERNS = [
            "Unit testing SUCCESSFUL",
            "Unit testing FAILED",
            "Unit testing",  # Catch-all for any unit testing related comments
        ]
        
        unresolved = []
        for c in all_comments:
            # Skip deleted or resolved comments
            if c.get("deleted"):
                continue
            if c.get("resolution") is not None:
                continue
            # Only process top-level comments (not replies)
            if c.get("parent"):
                continue
            
            # Skip comments matching exclude patterns
            content = c.get("content", {}).get("raw", "")
            if any(pattern in content for pattern in EXCLUDE_PATTERNS):
                logger.debug(f"Skipping comment {c['id']} - matches exclude pattern")
                continue
            
            # Build the conversation thread
            thread = []
            thread.append({
                "author": c["user"]["display_name"],
                "content": c["content"]["raw"],
                "created_on": c["created_on"],
                "is_reply": False,
            })
            
            # Add all replies to this comment
            for reply in replies_by_parent.get(c["id"], []):
                if not reply.get("deleted"):
                    thread.append({
                        "author": reply["user"]["display_name"],
                        "content": reply["content"]["raw"],
                        "created_on": reply["created_on"],
                        "is_reply": True,
                    })
            
            # Format the full conversation content
            if len(thread) > 1:
                # Multiple messages - format as a conversation
                conversation_parts = []
                for i, msg in enumerate(thread):
                    prefix = "Reply" if msg["is_reply"] else "Comment"
                    conversation_parts.append(f"**{msg['author']}** ({prefix}):\n{msg['content']}")
                full_content = "\n\n---\n\n".join(conversation_parts)
            else:
                # Single comment - just use the content
                full_content = c["content"]["raw"]
            
            comment = {
                "comment_id": c["id"],
                "author": c["user"]["display_name"],
                "content": full_content,
                "created_on": c["created_on"],
                "reply_count": len(thread) - 1,
            }
            
            # Add inline location if present
            if inline := c.get("inline"):
                comment["file_path"] = inline.get("path")
                comment["line_number"] = inline.get("to") or inline.get("from")
            
            unresolved.append(comment)
        
        if return_resolved_ids:
            return unresolved, resolved_ids
        return unresolved
    
    async def get_file_content(
        self, 
        repo_slug: str, 
        commit_or_branch: str, 
        file_path: str
    ) -> Optional[str]:
        """
        Fetch raw file content from a specific commit or branch.
        
        Args:
            repo_slug: Repository slug
            commit_or_branch: Commit hash or branch name
            file_path: Path to the file in the repository
            
        Returns:
            File content as string, or None if not found
        """
        import urllib.parse
        
        # URL encode the file path and branch/commit
        path_encoded = urllib.parse.quote(file_path, safe='')
        ref_encoded = urllib.parse.quote(commit_or_branch, safe='')
        
        endpoint = f"/repositories/{self.workspace}/{repo_slug}/src/{ref_encoded}/{path_encoded}"
        
        # Get auth headers
        headers = await self._get_auth_headers()
        # Request raw content, not JSON metadata
        headers["Accept"] = "text/plain"
        auth = self._get_legacy_auth()
        
        url = f"{BASE_URL}{endpoint}"
        
        async with httpx.AsyncClient(follow_redirects=True, timeout=30.0) as client:
            try:
                resp = await client.get(url, headers=headers, auth=auth)
                if resp.status_code == 200:
                    content_type = resp.headers.get("content-type", "")
                    # If we got JSON instead of raw content, it's metadata not the file
                    if "application/json" in content_type:
                        logger.debug(f"Got JSON instead of raw content for {file_path}")
                        return None
                    logger.debug(f"Successfully fetched code context for {file_path}:{commit_or_branch}")
                    return resp.text
                else:
                    logger.warning(f"Failed to fetch file {file_path} from {commit_or_branch}: HTTP {resp.status_code}")
                    return None
            except Exception as e:
                logger.warning(f"Error fetching file {file_path}: {e}")
                return None
    
    async def get_code_context(
        self, 
        repo_slug: str, 
        source_branch: str, 
        file_path: str, 
        line_number: int,
        context_lines: int = 3
    ) -> Optional[str]:
        """
        Get code context (surrounding lines) for a specific line in a file.
        
        Args:
            repo_slug: Repository slug
            source_branch: Source branch of the PR
            file_path: Path to the file
            line_number: The line number the comment is attached to
            context_lines: Number of lines to include before and after
            
        Returns:
            Formatted code snippet with line numbers, or None if not available
        """
        content = await self.get_file_content(repo_slug, source_branch, file_path)
        if not content:
            return None
        
        lines = content.split('\n')
        total_lines = len(lines)
        
        # Calculate the range of lines to include
        start_line = max(1, line_number - context_lines)
        end_line = min(total_lines, line_number + context_lines)
        
        # Extract the relevant lines with line numbers
        code_lines = []
        for i in range(start_line, end_line + 1):
            line_content = lines[i - 1] if i <= total_lines else ""
            # Mark the commented line
            marker = "→ " if i == line_number else "  "
            code_lines.append(f"{marker}{i:4d} | {line_content}")
        
        return '\n'.join(code_lines)
    
    async def enrich_comments_with_code_context(
        self,
        comments: list[dict],
        repo_slug: str,
        source_branch: str,
        context_lines: int = 3
    ) -> list[dict]:
        """
        Add code context to comments that have file_path and line_number.
        
        Args:
            comments: List of comment dicts from get_unresolved_comments
            repo_slug: Repository slug
            source_branch: Source branch of the PR
            context_lines: Number of lines to include before and after
            
        Returns:
            Comments list with code_context added where applicable
        """
        inline_count = 0
        enriched_count = 0
        
        for comment in comments:
            file_path = comment.get("file_path")
            line_number = comment.get("line_number")
            
            if file_path and line_number:
                inline_count += 1
                code_context = await self.get_code_context(
                    repo_slug, 
                    source_branch, 
                    file_path, 
                    line_number,
                    context_lines
                )
                comment["code_context"] = code_context
                if code_context:
                    enriched_count += 1
        
        if inline_count > 0:
            logger.info(f"[{repo_slug}] Enriched {enriched_count}/{inline_count} inline comments with code context")
        
        return comments
    
    async def get_comment_resolution_status(self, repo_slug: str, pr_id: int, comment_ids: list[int], for_author: bool = True) -> dict[int, bool]:
        """
        Check the resolution status of specific comments.
        Returns a dict mapping comment_id -> is_resolved.
        """
        if not comment_ids:
            return {}
        
        endpoint = f"/repositories/{self.workspace}/{repo_slug}/pullrequests/{pr_id}/comments"
        all_comments = await self._api_request_paginated(endpoint, category="comment_resolution", for_author=for_author)
        
        # Build resolution status map
        resolution_status = {}
        for c in all_comments:
            cid = c.get("id")
            if cid in comment_ids:
                # Comment is resolved if it has a resolution object
                resolution_status[cid] = c.get("resolution") is not None
        
        return resolution_status

    async def get_pr_details(self, repo_slug: str, pr_id: int, for_author: bool = True) -> dict:
        """Get PR details including branch info and conflict status."""
        endpoint = f"/repositories/{self.workspace}/{repo_slug}/pullrequests/{pr_id}"
        result = await self._api_request(endpoint, category="pr_details", for_author=for_author)
        
        if "error" in result:
            return {}
        
        # Check for merge conflicts - Bitbucket uses 'state' field
        # OPEN = no issues, SUPERSEDED = replaced, MERGED = merged, DECLINED = declined
        # For conflicts, we check the 'merge' field or diffstat
        # The most reliable way is to check if the PR has merge conflicts via the merge field
        has_conflicts = False
        
        # Method 1: Check the merge field if present
        merge_info = result.get("merge", {})
        if merge_info:
            has_conflicts = merge_info.get("status") == "conflict"
        
        # Method 2: Some Bitbucket versions use a different indicator
        # Check for 'properties' with merge_blocker or similar
        properties = result.get("properties", {})
        if properties.get("merge_blocker"):
            has_conflicts = True
        
        return {
            "title": result.get("title", ""),
            "source_branch": result["source"]["branch"]["name"],
            "destination_branch": result["destination"]["branch"]["name"],
            "has_conflicts": has_conflicts,
        }
    
    async def get_branch_behind_count(
        self, 
        repo_slug: str, 
        source_branch: str, 
        destination_branch: str, 
        for_author: bool = True
    ) -> int:
        """
        Get the number of commits the source branch is behind the destination branch.
        
        Uses Bitbucket API to compare branches and count commits that are in 
        destination but not in source.
        
        Args:
            repo_slug: Repository slug
            source_branch: The PR's source branch
            destination_branch: The PR's destination/target branch
            for_author: Whether this is for the author's PR (for stats)
            
        Returns:
            Number of commits behind (0 if up-to-date, -1 if unable to determine)
        """
        try:
            import urllib.parse
            
            # URL encode branch names
            source_encoded = urllib.parse.quote(source_branch, safe='')
            dest_encoded = urllib.parse.quote(destination_branch, safe='')
            
            # Use the commits endpoint with include/exclude to get commits in destination but not in source
            # This gives us commits that the source branch is missing (behind count)
            endpoint = f"/repositories/{self.workspace}/{repo_slug}/commits?include={dest_encoded}&exclude={source_encoded}&pagelen=1"
            
            result = await self._api_request(endpoint, category="branch_compare", for_author=for_author)
            
            if isinstance(result, dict) and "error" in result:
                logger.debug(f"Branch compare failed for {repo_slug}/{source_branch}..{destination_branch}: {result}")
                return -1
            
            # The 'size' field in the response tells us the total count
            # If not available, we can count from 'values' but that's paginated
            if "size" in result:
                behind_count = result["size"]
                logger.debug(f"Branch {source_branch} is {behind_count} commits behind {destination_branch}")
                return behind_count
            
            # Fallback: if size isn't available, check if there are any commits
            values = result.get("values", [])
            if not values:
                return 0
            
            # If there are commits but no size, we need to paginate to count
            # For now, return an estimate based on whether there's a next page
            if result.get("next"):
                # There are more pages, so at least more than pagelen commits
                return len(values) + 1  # Indicate there are more
            
            return len(values)
            
        except Exception as e:
            logger.warning(f"Failed to get behind count for {repo_slug}/{source_branch}..{destination_branch}: {e}")
            return -1

    async def check_pr_has_conflicts(self, repo_slug: str, source_branch: str, destination_branch: str, for_author: bool = True) -> bool:
        """
        Check if a PR has merge conflicts using the diffstat endpoint with branch specs.
        Uses format: /diffstat/{source}..{destination} which returns "merge conflict" status.
        """
        try:
            # URL encode branch names in case they have special characters
            import urllib.parse
            source_encoded = urllib.parse.quote(source_branch, safe='')
            dest_encoded = urllib.parse.quote(destination_branch, safe='')
            
            # Use the branch diff endpoint, not the PR diffstat endpoint
            # This is the correct way to detect conflicts per Bitbucket docs
            endpoint = f"/repositories/{self.workspace}/{repo_slug}/diffstat/{source_encoded}..{dest_encoded}"
            
            diffstat = await self._api_request(endpoint, category="check_conflicts", for_author=for_author)
            
            if isinstance(diffstat, dict) and "error" in diffstat:
                logger.debug(f"Diffstat request failed for {repo_slug}/{source_branch}..{destination_branch}: {diffstat}")
                return False
            
            # Check if any file has "merge conflict" status
            for file_stat in diffstat.get("values", []):
                if file_stat.get("status") == "merge conflict":
                    logger.info(f"Conflict detected in {repo_slug}: {file_stat.get('old', {}).get('path') or file_stat.get('new', {}).get('path')}")
                    return True
            
            return False
        except Exception as e:
            logger.warning(f"Failed to check conflicts for {repo_slug}/{source_branch}..{destination_branch}: {e}")
            return False
    
    async def get_all_open_prs_with_branches(
        self, 
        repos: Optional[list[str]] = None,
        check_conflicts_for_author_only: bool = True
    ) -> list[dict]:
        """
        Get all open PRs across repositories with their branch info.
        Used for chain detection and conflict checking.
        
        Now uses cached PR lists to avoid duplicate API calls.
        
        Args:
            repos: Optional list of repos to check
            check_conflicts_for_author_only: If True, only make additional conflict API calls
                for PRs authored by the configured author (PR_AUTHOR_FILTER). Other PRs will
                have has_conflicts=None. This significantly reduces API calls.
        """
        repos_to_check = repos or REPOSITORIES
        all_prs = []
        author_to_match = PR_AUTHOR_FILTER
        
        if check_conflicts_for_author_only and author_to_match:
            logger.info(f"Optimized mode: Only checking conflicts for PRs by '{author_to_match}'")
        
        for repo_slug in repos_to_check:
            try:
                # Use cached PR list instead of making new API call
                raw_prs = await self._fetch_repo_prs_cached(repo_slug)
                
                for pr in raw_prs:
                    source_branch = pr["source"]["branch"]["name"]
                    destination_branch = pr["destination"]["branch"]["name"]
                    author_display = pr["author"]["display_name"]
                    
                    # Determine if this is the user's PR
                    is_authored_by_user = self._is_authored_by_user(pr, author_to_match)
                    
                    # Only check conflicts for user's PRs to reduce API calls
                    # For other PRs, we still need the branch info for chain detection
                    has_conflicts = None
                    if not check_conflicts_for_author_only or is_authored_by_user:
                        has_conflicts = await self.check_pr_has_conflicts(repo_slug, source_branch, destination_branch, for_author=is_authored_by_user)
                    
                    all_prs.append({
                        "repo_slug": repo_slug,
                        "pr_id": pr["id"],
                        "title": pr.get("title", ""),
                        "source_branch": source_branch,
                        "destination_branch": destination_branch,
                        "has_conflicts": has_conflicts,
                        "author": author_display,
                        "is_authored_by_user": is_authored_by_user,
                    })
            except Exception as e:
                logger.warning(f"Failed to fetch PRs for {repo_slug}: {e}")
                continue
        
        authored_count = sum(1 for p in all_prs if p.get("is_authored_by_user"))
        logger.info(f"Found {len(all_prs)} total PRs, {authored_count} authored by user (conflict checks made)")
        
        return all_prs
    
    def detect_pr_chains(self, prs: list[dict]) -> dict[str, dict]:
        """
        Detect PR chains where one PR's destination is another PR's source.
        Returns a dict mapping {repo_slug}_{pr_id} to chain info.
        
        Chain info includes:
        - is_chained: bool - whether this PR is part of a chain
        - chain_position: int - position in chain (1 = base, 2 = depends on 1, etc.)
        - chain_total: int - total PRs in chain
        - depends_on: list - PRs this one depends on (destination branch matches their source)
        - depended_by: list - PRs that depend on this one
        """
        # Build a map of source_branch -> list of PRs
        source_branch_map: dict[tuple[str, str], list[dict]] = {}  # (repo_slug, branch) -> [prs]
        
        for pr in prs:
            key = (pr["repo_slug"], pr["source_branch"])
            if key not in source_branch_map:
                source_branch_map[key] = []
            source_branch_map[key].append(pr)
        
        chains: dict[str, dict] = {}
        
        for pr in prs:
            pr_key = f"{pr['repo_slug']}_{pr['pr_id']}"
            
            # Check if this PR's destination is another PR's source (this PR depends on that one)
            dest_key = (pr["repo_slug"], pr["destination_branch"])
            depends_on = source_branch_map.get(dest_key, [])
            
            # Check if any PR has this PR's source as its destination (they depend on this one)
            depended_by = []
            for other_pr in prs:
                if other_pr["repo_slug"] == pr["repo_slug"] and other_pr["destination_branch"] == pr["source_branch"]:
                    depended_by.append(other_pr)
            
            is_chained = len(depends_on) > 0 or len(depended_by) > 0
            
            # Calculate chain position (how many levels of dependencies)
            chain_position = 1
            chain_total = 1
            
            if is_chained:
                # Walk up the chain to find position
                visited = set()
                current_dest = pr["destination_branch"]
                while True:
                    found_parent = False
                    for parent_pr in prs:
                        if parent_pr["repo_slug"] == pr["repo_slug"] and parent_pr["source_branch"] == current_dest:
                            parent_key = f"{parent_pr['repo_slug']}_{parent_pr['pr_id']}"
                            if parent_key not in visited:
                                visited.add(parent_key)
                                chain_position += 1
                                current_dest = parent_pr["destination_branch"]
                                found_parent = True
                                break
                    if not found_parent:
                        break
                
                # Walk down to count total
                visited = set()
                to_visit = [pr]
                chain_prs = [pr]
                while to_visit:
                    current = to_visit.pop(0)
                    current_key = f"{current['repo_slug']}_{current['pr_id']}"
                    if current_key in visited:
                        continue
                    visited.add(current_key)
                    
                    # Find PRs that depend on current (their dest = current's source)
                    for child_pr in prs:
                        if child_pr["repo_slug"] == current["repo_slug"] and child_pr["destination_branch"] == current["source_branch"]:
                            child_key = f"{child_pr['repo_slug']}_{child_pr['pr_id']}"
                            if child_key not in visited:
                                to_visit.append(child_pr)
                                chain_prs.append(child_pr)
                    
                    # Find PRs that current depends on
                    for parent_pr in prs:
                        if parent_pr["repo_slug"] == current["repo_slug"] and parent_pr["source_branch"] == current["destination_branch"]:
                            parent_key = f"{parent_pr['repo_slug']}_{parent_pr['pr_id']}"
                            if parent_key not in visited:
                                to_visit.append(parent_pr)
                                chain_prs.append(parent_pr)
                
                chain_total = len(set(f"{p['repo_slug']}_{p['pr_id']}" for p in chain_prs))
            
            chains[pr_key] = {
                "is_chained": is_chained,
                "chain_position": chain_position,
                "chain_total": chain_total,
                "depends_on": [f"{p['repo_slug']}_{p['pr_id']}" for p in depends_on],
                "depended_by": [f"{p['repo_slug']}_{p['pr_id']}" for p in depended_by],
                "destination_branch": pr["destination_branch"],
            }
        
        return chains
    
    async def get_pr_build_statuses(self, repo_slug: str, pr_id: int, for_author: bool = True) -> list[dict]:
        """
        Get all build/commit statuses for a PR.
        Returns list of build statuses with name, state, url, and description.
        """
        endpoint = f"/repositories/{self.workspace}/{repo_slug}/pullrequests/{pr_id}/statuses"
        all_statuses = await self._api_request_paginated(endpoint, category="build_statuses", for_author=for_author)
        
        builds = []
        for status in all_statuses:
            builds.append({
                "key": status.get("key", ""),
                "name": status.get("name", status.get("key", "Unknown")),
                "state": status.get("state", "INPROGRESS"),  # SUCCESSFUL, FAILED, INPROGRESS, STOPPED
                "url": status.get("url", ""),
                "description": status.get("description", ""),
            })
        
        return builds
    
    async def post_comment_reply(
        self, 
        repo_slug: str, 
        pr_id: int, 
        parent_comment_id: int,
        message: str,
        for_author: bool = True
    ) -> dict:
        """
        Post a reply to an existing PR comment.
        
        Args:
            repo_slug: Repository slug
            pr_id: Pull request ID
            parent_comment_id: ID of the comment to reply to
            message: The reply message content
            for_author: Whether this is for the author's PR (for stats)
            
        Returns:
            Dict with the created comment data or error
        """
        endpoint = f"/repositories/{self.workspace}/{repo_slug}/pullrequests/{pr_id}/comments"
        
        payload = {
            "content": {
                "raw": message
            },
            "parent": {
                "id": parent_comment_id
            }
        }
        
        result = await self._api_request(
            endpoint, 
            category="post_comment", 
            for_author=for_author,
            method="POST",
            json_data=payload
        )
        
        if "error" in result:
            logger.error(f"Failed to post comment reply: {result}")
            return result
        
        logger.info(f"Posted reply to comment {parent_comment_id} on PR #{pr_id}")
        return {
            "success": True,
            "comment_id": result.get("id"),
            "message": "Reply posted successfully"
        }
    
    async def resolve_comment(
        self, 
        repo_slug: str, 
        pr_id: int, 
        comment_id: int,
        for_author: bool = True
    ) -> dict:
        """
        Resolve a PR comment thread.
        
        Uses POST to the /resolve endpoint (not PUT).
        
        Args:
            repo_slug: Repository slug
            pr_id: Pull request ID
            comment_id: ID of the comment to resolve
            for_author: Whether this is for the author's PR (for stats)
            
        Returns:
            Dict indicating success or error
        """
        # POST to the resolve endpoint
        endpoint = f"/repositories/{self.workspace}/{repo_slug}/pullrequests/{pr_id}/comments/{comment_id}/resolve"
        
        result = await self._api_request(
            endpoint, 
            category="resolve_comment", 
            for_author=for_author,
            method="POST",
            json_data={}
        )
        
        if "error" in result:
            logger.error(f"Failed to resolve comment {comment_id}: {result}")
            return result
        
        logger.info(f"Resolved comment {comment_id} on PR #{pr_id}")
        
        # Invalidate the PR comments cache since resolution status changed
        cache_key = f"list_prs:{self.workspace}:{repo_slug}"
        response_cache.invalidate(cache_key)
        
        return {
            "success": True,
            "message": f"Comment {comment_id} resolved"
        }
    
    async def post_reply_and_resolve(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        message: str,
        for_author: bool = True
    ) -> dict:
        """
        Post a reply to a comment and then resolve the comment thread.
        
        This is the typical workflow when addressing a PR comment -
        you reply explaining what was done, then resolve the thread.
        
        Args:
            repo_slug: Repository slug
            pr_id: Pull request ID
            comment_id: ID of the comment to reply to and resolve
            message: The reply message content
            for_author: Whether this is for the author's PR (for stats)
            
        Returns:
            Dict with success status and details
        """
        # Step 1: Post the reply
        reply_result = await self.post_comment_reply(
            repo_slug, pr_id, comment_id, message, for_author
        )
        
        if "error" in reply_result:
            return reply_result
        
        # Step 2: Resolve the comment
        resolve_result = await self.resolve_comment(
            repo_slug, pr_id, comment_id, for_author
        )
        
        if "error" in resolve_result:
            return {
                "partial_success": True,
                "reply_posted": True,
                "reply_comment_id": reply_result.get("comment_id"),
                "resolved": False,
                "error": resolve_result.get("error"),
                "message": "Reply posted but failed to resolve comment"
            }
        
        return {
            "success": True,
            "reply_comment_id": reply_result.get("comment_id"),
            "resolved": True,
            "message": "Reply posted and comment resolved"
        }
    
    async def fetch_new_comments(self, repos: Optional[list[str]] = None) -> list[dict]:
        """
        Fetch all unresolved comments from open PRs across repositories.
        Returns list of task dictionaries ready to be inserted into database.
        
        Note: This method now uses get_open_prs() which includes branch info,
        eliminating the need for separate get_pr_details() calls.
        """
        repos_to_check = repos or REPOSITORIES
        new_tasks = []
        
        author_filter = PR_AUTHOR_FILTER
        logger.info(f"Starting Bitbucket sync for {len(repos_to_check)} repositories: {repos_to_check}")
        if author_filter:
            logger.info(f"Filtering PRs by author: '{author_filter}'")
        else:
            logger.info("No author filter set - syncing all PRs (set BITBUCKET_PR_AUTHOR to filter)")
        
        # Check credentials
        if not LEGACY_PASSWORD:
            logger.error("BITBUCKET_APP_PASSWORD not set - sync will fail")
        if not WORKSPACE:
            logger.error("BITBUCKET_WORKSPACE not set - sync will fail")
        
        for repo_slug in repos_to_check:
            try:
                # Get all open PRs (filtered by author via get_open_prs)
                # Now includes source_branch and destination_branch from list_prs response
                prs = await self.get_open_prs(repo_slug)
                logger.info(f"[{repo_slug}] Found {len(prs)} open PRs (authored by user)")
                
                for pr in prs:
                    pr_id = pr["id"]
                    
                    # No longer calling get_pr_details() - branch info now comes from get_open_prs()
                    
                    # Get unresolved comments - these are for author's PRs
                    comments = await self.get_unresolved_comments(repo_slug, pr_id, for_author=True)
                    
                    # Enrich comments with code context for inline comments
                    source_branch = pr.get("source_branch", "")
                    if source_branch:
                        comments = await self.enrich_comments_with_code_context(
                            comments, repo_slug, source_branch
                        )
                    
                    total_replies = sum(c.get("reply_count", 0) for c in comments)
                    logger.info(f"[{repo_slug}] PR #{pr_id} '{pr.get('title', 'N/A')[:50]}' - {len(comments)} comment threads ({total_replies} replies)")
                    
                    for comment in comments:
                        task_id = f"{repo_slug}_{pr_id}_{comment['comment_id']}"
                        
                        new_tasks.append({
                            "id": task_id,
                            "workspace": self.workspace,
                            "repo_slug": repo_slug,
                            "pr_id": pr_id,
                            "pr_title": pr.get("title", ""),
                            "pr_branch": pr.get("source_branch", ""),  # From list_prs, not pr_details
                            "comment_id": comment["comment_id"],
                            "comment_author": comment["author"],
                            "comment_content": comment["content"],
                            "file_path": comment.get("file_path"),
                            "line_number": comment.get("line_number"),
                            "code_context": comment.get("code_context"),
                            "status": "todo",
                            "created_on": comment.get("created_on"),  # Bitbucket timestamp
                        })
                        
            except Exception as e:
                logger.error(f"Error syncing {repo_slug}: {e}", exc_info=True)
                continue
        
        logger.info(f"Sync complete: Found {len(new_tasks)} total unresolved comments across all repos")
        return new_tasks
    
    async def full_sync(self, repos: Optional[list[str]] = None) -> dict:
        """
        Unified sync that fetches all data in a single pass with minimal API calls.
        
        This method combines the functionality of:
        - fetch_new_comments() 
        - get_all_open_prs_with_branches()
        - get_pr_build_statuses()
        - get_comment_resolution_status() (now included in comment fetch)
        
        Returns a dict containing:
        - tasks: List of task dicts for new comments
        - all_prs: List of all PRs with branch info (for chain detection)
        - builds_by_pr: Dict mapping pr_key to build statuses
        - chains: Dict of chain info per PR
        - resolved_comment_ids: Set of comment IDs that are resolved (for updating existing tasks)
        - open_pr_keys: Set of "{repo_slug}_{pr_id}" for all open PRs (for auto-archiving closed PRs)
        """
        repos_to_check = repos or REPOSITORIES
        author_filter = PR_AUTHOR_FILTER
        
        logger.info(f"Starting unified sync for {len(repos_to_check)} repositories: {repos_to_check}")
        if author_filter:
            logger.info(f"Filtering PRs by author: '{author_filter}'")
        
        # Check credentials
        if not LEGACY_PASSWORD:
            logger.error("BITBUCKET_APP_PASSWORD not set - sync will fail")
        if not WORKSPACE:
            logger.error("BITBUCKET_WORKSPACE not set - sync will fail")
        
        all_prs = []  # All PRs for chain detection
        new_tasks = []  # Tasks from comments
        builds_by_pr: dict[str, list[dict]] = {}  # Build statuses
        all_resolved_ids: set[int] = set()  # All resolved comment IDs across all PRs
        
        # Step 1: Fetch PR lists for all repos (with caching - 3 API calls max)
        for repo_slug in repos_to_check:
            try:
                raw_prs = await self._fetch_repo_prs_cached(repo_slug)
                
                for pr in raw_prs:
                    source_branch = pr["source"]["branch"]["name"]
                    destination_branch = pr["destination"]["branch"]["name"]
                    author_display = pr["author"]["display_name"]
                    is_authored_by_user = self._is_authored_by_user(pr, author_filter)
                    pr_id = pr["id"]
                    pr_key = f"{repo_slug}_{pr_id}"
                    
                    # Store PR info for chain detection (all PRs)
                    pr_info = {
                        "repo_slug": repo_slug,
                        "pr_id": pr_id,
                        "title": pr.get("title", ""),
                        "source_branch": source_branch,
                        "destination_branch": destination_branch,
                        "author": author_display,
                        "is_authored_by_user": is_authored_by_user,
                        "has_conflicts": None,  # Will be set below for user's PRs
                    }
                    
                    # For user's PRs only: fetch additional data
                    if is_authored_by_user:
                        # Check conflicts (1 API call per user's PR)
                        has_conflicts = await self.check_pr_has_conflicts(
                            repo_slug, source_branch, destination_branch, for_author=True
                        )
                        pr_info["has_conflicts"] = has_conflicts
                        
                        # Fetch comments AND resolved IDs (1+ API call per user's PR)
                        # This eliminates the need for separate resolution status API calls
                        comments, resolved_ids = await self.get_unresolved_comments(
                            repo_slug, pr_id, for_author=True, return_resolved_ids=True
                        )
                        all_resolved_ids.update(resolved_ids)
                        
                        # Enrich comments with code context for inline comments
                        if source_branch:
                            comments = await self.enrich_comments_with_code_context(
                                comments, repo_slug, source_branch
                            )
                        
                        total_replies = sum(c.get("reply_count", 0) for c in comments)
                        logger.info(f"[{repo_slug}] PR #{pr_id} '{pr.get('title', 'N/A')[:50]}' - {len(comments)} comments ({total_replies} replies), {len(resolved_ids)} resolved")
                        
                        # Create tasks from comments
                        for comment in comments:
                            task_id = f"{repo_slug}_{pr_id}_{comment['comment_id']}"
                            new_tasks.append({
                                "id": task_id,
                                "workspace": self.workspace,
                                "repo_slug": repo_slug,
                                "pr_id": pr_id,
                                "pr_title": pr.get("title", ""),
                                "pr_branch": source_branch,  # From list_prs, no need for pr_details
                                "comment_id": comment["comment_id"],
                                "comment_author": comment["author"],
                                "comment_content": comment["content"],
                                "file_path": comment.get("file_path"),
                                "line_number": comment.get("line_number"),
                                "code_context": comment.get("code_context"),
                                "status": "todo",
                                "created_on": comment.get("created_on"),  # Bitbucket timestamp
                            })
                        
                        # Fetch build statuses (1 API call per user's PR)
                        builds = await self.get_pr_build_statuses(repo_slug, pr_id, for_author=True)
                        builds_by_pr[pr_key] = builds
                    
                    all_prs.append(pr_info)
                    
            except Exception as e:
                logger.error(f"Error syncing {repo_slug}: {e}", exc_info=True)
                continue
        
        # Step 2: Detect chains (no API calls, just computation)
        chains = self.detect_pr_chains(all_prs)
        
        # Build set of open PR keys for auto-archiving tasks from closed PRs
        open_pr_keys = {f"{p['repo_slug']}_{p['pr_id']}" for p in all_prs}
        
        authored_count = sum(1 for p in all_prs if p.get("is_authored_by_user"))
        logger.info(f"Unified sync complete: {len(all_prs)} PRs ({authored_count} by user), {len(new_tasks)} comments, {len(all_resolved_ids)} resolved, {len(builds_by_pr)} build sets")
        
        return {
            "tasks": new_tasks,
            "all_prs": all_prs,
            "builds_by_pr": builds_by_pr,
            "chains": chains,
            "resolved_comment_ids": all_resolved_ids,
            "open_pr_keys": open_pr_keys,
        }
