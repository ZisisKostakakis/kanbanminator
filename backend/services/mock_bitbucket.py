"""Mock Bitbucket service for demo mode."""

from typing import Optional


class MockBitbucketSyncService:
    """Mock Bitbucket sync service that returns hardcoded data."""

    def __init__(self, user=None, db=None):
        self.user = user
        self.db = db

    async def full_sync(self):
        """Return empty - tasks already seeded."""
        return {
            "new_tasks": 0,
            "updated_tasks": 0,
            "resolved_tasks": 0,
            "total_tasks": 7,
        }

    async def list_prs(self, repo_slug: str):
        """Return fake PRs."""
        return [
            {
                "id": 123,
                "title": "Add user profile validation",
                "source_branch": "feature/user-profile",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "comment_count": 1,
            },
            {
                "id": 124,
                "title": "Implement password reset flow",
                "source_branch": "feature/password-reset",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "comment_count": 1,
            },
            {
                "id": 125,
                "title": "Fix SQL injection vulnerability",
                "source_branch": "bugfix/sql-injection",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "comment_count": 1,
            },
        ]

    async def get_pr_details(self, repo_slug: str, pr_id: int):
        """Return mock PR metadata."""
        prs = {
            123: {
                "id": 123,
                "title": "Add user profile validation",
                "source_branch": "feature/user-profile",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "comment_count": 1,
            },
            124: {
                "id": 124,
                "title": "Implement password reset flow",
                "source_branch": "feature/password-reset",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "comment_count": 1,
            },
            125: {
                "id": 125,
                "title": "Fix SQL injection vulnerability",
                "source_branch": "bugfix/sql-injection",
                "destination_branch": "main",
                "author": "demo-user",
                "state": "OPEN",
                "comment_count": 1,
            },
        }
        return prs.get(pr_id, {})

    async def get_build_statuses(self, repo_slug: str, pr_id: int):
        """Return fake build status."""
        return [
            {
                "key": "ci-build",
                "name": "CI Build",
                "state": "SUCCESSFUL",
                "url": "https://demo.example.com/builds/123",
                "description": "All checks passed",
            }
        ]

    async def post_reply_and_resolve(
        self,
        repo_slug: str,
        pr_id: int,
        comment_id: int,
        message: str,
        for_author: bool = False,
    ):
        """Return mock success."""
        return {
            "success": True,
            "reply_comment_id": comment_id + 1000,
            "resolved": True,
        }

    async def check_merge_conflicts(self, repo_slug: str, pr_id: int):
        """Return no conflicts."""
        return {
            "has_conflicts": False,
            "conflicting_files": [],
        }
