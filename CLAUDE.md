# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

**Kanbanminator** is a Kanban board application for managing PR review comments with AI-assisted code changes. It integrates with Bitbucket to sync PR comments, organize them into workflow stages, and can trigger AI agents (Cursor Agent with Opus 4.5) to automatically process and fix comments.

**Stack:**
- Backend: FastAPI (Python 3.11+), SQLAlchemy, SQLite
- Frontend: React 19, TypeScript, Vite, Tailwind CSS
- Real-time: WebSockets for live updates

## Development Commands

### Quick Start
```bash
# Start both backend and frontend in separate terminals
./start-dev.sh
```

### Backend
```bash
# Setup (first time)
uv venv
source .venv/bin/activate
uv pip install -e .

# Run server
cd backend
uvicorn main:app --reload --port 8000

# Run with development dependencies
uv pip install -e ".[dev]"
```

### Frontend
```bash
cd frontend

# Install dependencies
npm install

# Development server
npm run dev

# Build for production
npm run build

# Lint
npm run lint
```

## Architecture

### Backend Structure

**Main Application** (`backend/main.py`):
- FastAPI app with WebSocket support for real-time updates
- OAuth authentication (Google + Bitbucket per-user tokens)
- RESTful API endpoints for task management
- Background scheduler for periodic Bitbucket sync
- Push queue service for serializing approval operations

**Core Models** (`backend/models.py`):
- `Task`: PR comment with status, proposed changes, state history
- `User`: Authenticated user with optional Bitbucket OAuth tokens
- `QuickReply`: User-defined quick reply templates
- `TaskStatus`: `comments`, `todo`, `in_progress`, `review`, `done`, `archived`
- `ActionType`: `accept` (AI fixes code), `reject` (draft reply)

**Database** (`backend/database.py`):
- SQLite with SQLAlchemy ORM
- Manual migrations via `_run_migrations()` (adds columns if missing)
- Database file: `pr_kanban.db` in project root

**Services**:
- `bitbucket_sync.py`: Fetches PR comments from Bitbucket API, supports per-user OAuth or legacy app password
- `agent_trigger.py`: Triggers Cursor Agent to process comments, creates isolated workspaces
- `workspace_manager.py`: Manages per-user git repository clones with branch-level locking
- `push_queue.py`: Queues and serializes push operations per branch to prevent conflicts
- `rebase_service.py`: Handles PR rebasing, squashing, and merge conflict detection
- `bitbucket_auth.py`: OAuth flow and token refresh for Bitbucket
- `encryption.py`: Encrypts/decrypts OAuth tokens in database

**Auth** (`backend/auth.py`):
- Google OAuth for user authentication
- JWT tokens for API access
- Per-user Bitbucket OAuth tokens (optional)
- Email allowlist via `ALLOWED_EMAILS` environment variable

**Scheduler** (`backend/scheduler.py`):
- Background task for periodic Bitbucket sync
- Configurable interval and enable/disable via settings

### Frontend Structure

**Core Components**:
- `KanbanBoard.tsx`: Main board with drag-and-drop columns
- `TaskCard.tsx`: Individual task card with actions
- `TaskDetailModal.tsx`: Full task details, diff viewer, edit capabilities
- `PRRebasePage.tsx`: PR management UI with rebase, squash, conflict resolution
- `SettingsModal.tsx`: User settings, Bitbucket connection, sync configuration

**Context**:
- `AuthContext.tsx`: User authentication state
- `AppContext.tsx`: Global app state (tasks, builds, metadata)
- `UndoRedoContext.tsx`: Undo/redo for task state changes

**Types** (`types.ts`):
- `Task`: Matches backend schema
- `TaskStatus`, `ActionType`, `BuildState`
- `PRMetadata`: Conflict status, chain info
- `ProposedChanges`: AI-generated code changes or rejection drafts

**API Client** (`api.ts`):
- Centralized API calls to backend
- Handles authentication headers

## Key Workflows

### Task Lifecycle
1. **Sync**: Bitbucket sync creates tasks for unresolved PR comments
2. **Todo**: New tasks appear in todo column
3. **Accept/Reject**: User chooses action, triggers AI agent
4. **In Progress**: Agent processes task (async)
5. **Review**: User reviews proposed changes or rejection draft
6. **Approve**: Commits changes, pushes, resolves comment
7. **Done**: Task marked complete

### AI Agent Integration
- When task is accepted, `AgentTrigger` creates isolated workspace
- Agent uses Bitbucket MCP tools for context
- Agent makes changes but does NOT commit
- Changes staged in workspace for human review
- Approval process: commits, pushes, resolves comment

### Workspace Management
- Per-user workspaces: `/data/workspaces/{user_id}/repos/{repo_slug}`
- Task workspaces: `/data/workspaces/{user_id}/tasks/{task_id}_{repo_slug}`
- Branch-level locks prevent concurrent pushes to same branch
- Workspaces use Bitbucket OAuth tokens for git operations

### Rebase Service
- Lists PRs with conflict detection
- Interactive rebase with squash support
- Conflict detection and resolution UI
- Build status polling for CI/CD feedback

## Environment Variables

Required for basic operation:
- `BITBUCKET_WORKSPACE`: Bitbucket workspace name
- `GOOGLE_CLIENT_ID`: Google OAuth client ID
- `GOOGLE_CLIENT_SECRET`: Google OAuth client secret
- `ALLOWED_EMAILS`: Comma-separated list of allowed user emails
- `JWT_SECRET_KEY`: Secret for signing JWT tokens

Optional (legacy mode):
- `BITBUCKET_USERNAME`: Username for app password (default: x-token-auth)
- `BITBUCKET_APP_PASSWORD`: Bitbucket app password
- `BITBUCKET_PR_AUTHOR`: Filter PRs by author
- `BITBUCKET_REPOSITORIES`: Comma-separated list of repos to monitor
- `REPOS_BASE_PATH`: Local path to repository clones (legacy)

Optional (per-user mode):
- `WORKSPACES_ROOT`: Root directory for per-user workspaces (default: /data/workspaces)
- `GIT_SSH_KEY_PATH`: SSH key for git operations (if not using OAuth)
- `ENCRYPTION_KEY`: Key for encrypting OAuth tokens in database

Optional (frontend):
- `FRONTEND_URL`: Frontend URL for OAuth redirects (default: http://localhost:5173)

## Testing

There is no automated test suite yet. `pytest` and `pytest-asyncio` are declared in the
`dev` extra (`uv pip install -e ".[dev]"`) as the intended framework, so new tests should
use pytest and live in `backend/tests/`.

Verify changes manually by running the app in demo mode, which needs no credentials:

```bash
# Backend
cd backend && DEMO_MODE=true uvicorn main:app --reload --port 8000

# Frontend
cd frontend && VITE_DEMO_MODE=true npm run dev
```

## Important Notes

### Database Migrations
- Manual migrations in `database.py` via `_run_migrations()`
- Checks for missing columns and adds them with ALTER TABLE
- Runs automatically on startup via `init_db()`

### WebSocket Updates
- All state changes broadcast to connected clients
- Message format: `{"type": "event_type", "data": {...}}`
- Events: `task_updated`, `sync_complete`, `build_status_updated`

### Bitbucket API
- Uses response caching to reduce API calls
- Tracks API statistics (calls per category, for author filter)
- Supports paginated responses
- Rate limiting considerations

### Branch Locks
- `BranchLockManager` prevents concurrent pushes to same branch
- Locks are per (user_id, repo_slug, branch) tuple
- Critical for multi-user deployments

### Task Workspaces
- Agent creates fresh clone for each task to avoid polluting user's repo
- Workspace cleaned up after approval or rejection
- Protects against accidental changes to uncommitted work

### Status Polling
- Real-time build status updates via WebSocket
- Frontend polls `/api/builds` endpoint when PR is active
- Caches build results to reduce API calls
