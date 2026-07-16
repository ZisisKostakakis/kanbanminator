# Demo Mode Architecture

## Overview

Kanbanminator includes a fully functional **demo mode** that allows users to explore all features without requiring:
- Google OAuth authentication
- Bitbucket API credentials
- Cursor Agent CLI installation
- Any external service connections

Demo mode is perfect for:
- Portfolio demonstrations
- Feature exploration without setup
- Local development without credentials
- CI/CD testing environments

## How It Works

### Backend Mocking

When `DEMO_MODE=true` is set, the backend bypasses all external dependencies:

1. **Authentication** (`backend/auth.py`)
   - `get_current_user()` returns a hardcoded demo user
   - No Google OAuth required
   - JWT tokens still work but are optional

2. **Database Seeding** (`backend/models.py`)
   - `seed_demo_tasks()` creates 7 realistic demo tasks
   - Tasks cover all workflow stages (todo, in_progress, review, done, comments)
   - Includes realistic PR metadata, file paths, code snippets

3. **Bitbucket API** (`backend/services/mock_bitbucket.py`)
   - All API calls return hardcoded data
   - No actual network requests
   - Simulates PRs, builds, conflicts, comments

4. **AI Agent** (`backend/services/agent_trigger.py`)
   - `fix_code()` returns mock code diffs
   - `draft_rejection()` returns mock rejection messages
   - Simulates 2-second processing delay for realism

5. **Git Operations** (`backend/services/workspace_manager.py`)
   - `clone_repository()` creates empty directories
   - `push_changes()` returns immediately
   - No actual git commands executed

6. **Push Queue** (`backend/services/push_queue.py`)
   - Processes approvals instantly
   - Returns mock commit hashes
   - Simulates queue transitions for UX

### Frontend Behavior

When `VITE_DEMO_MODE=true` is set:

1. **Auto-Login** (`frontend/src/context/AuthContext.tsx`)
   - Demo user set immediately on app load
   - No OAuth flow initiated

2. **Login Page** (`frontend/src/components/LoginPage.tsx`)
   - Shows "Exploring Demo Mode" message
   - Auto-redirects to main app after 1 second

3. **Demo Banner** (`frontend/src/App.tsx`)
   - Orange/yellow banner at top: "🎭 Demo Mode - Explore freely!"
   - Clearly indicates demo environment

4. **Settings Modal** (`frontend/src/components/SettingsModal.tsx`)
   - Hides Bitbucket connection section
   - Shows demo mode notice instead
   - Sync settings still visible but non-functional

## Demo Data

### Demo Tasks

The demo includes 7 tasks representing different scenarios:

1. **Fresh Todo Task** - Email validation comment
   - Status: `todo`
   - File: `src/validation.py`
   - Demonstrates: New unresolved comment

2. **Processing Task** - Rate limiting comment
   - Status: `in_progress`
   - Action: `accept`
   - Demonstrates: AI agent actively processing

3. **Code Fix Ready** - SQL injection fix
   - Status: `review`
   - Action: `accept`
   - Has: Mock code diff
   - Demonstrates: AI-generated code changes ready for approval

4. **Rejection Ready** - "Remember me" feature request
   - Status: `review`
   - Action: `reject`
   - Has: Mock rejection draft
   - Demonstrates: Polite rejection response

5. **Completed Task** - Dark mode contrast fix
   - Status: `done`
   - Has: Commit hash
   - Demonstrates: Approved and resolved comment

6. **Comment-Only Task** - Documentation note
   - Status: `comments`
   - No action required
   - Demonstrates: Reply-only comments (no resolve button)

7. **Another Todo Task** - Webhook retry logic
   - Status: `todo`
   - Different repo (`backend` vs `myapp`)
   - Demonstrates: Multi-repo support

### Demo User

```json
{
  "id": "demo-user-id",
  "email": "demo@kanbanminator.app",
  "name": "Demo User",
  "bitbucket_connected": false
}
```

## Running Demo Mode

### Local Development

```bash
# Terminal 1: Backend
cd backend
DEMO_MODE=true uvicorn main:app --reload --port 8000

# Terminal 2: Frontend
cd frontend
VITE_DEMO_MODE=true npm run dev
```

### Using .env Files

Backend (`.env.demo`):
```bash
DEMO_MODE=true
JWT_SECRET_KEY=demo-secret-key
BITBUCKET_WORKSPACE=demo-workspace
```

Frontend (`frontend/.env.demo`):
```bash
VITE_DEMO_MODE=true
VITE_API_URL=http://localhost:8000
```

Then run:
```bash
# Backend
cd backend
cp ../.env.demo .env
uvicorn main:app --reload

# Frontend
cd frontend
cp .env.demo .env.local
npm run dev
```

### Hosted Demo Deployment (AWS Lambda + Vercel)

The backend deploys as a container-image Lambda behind an API Gateway HTTP API
(Terraform in `aws_resources/`, image built from the root `Dockerfile`), and the
frontend deploys to Vercel as a static Vite build (`vercel.json`).

Backend:
```bash
make terraform.init
make terraform.apply   # provision Lambda, API Gateway, ECR, IAM
make deploy            # docker build + push to ECR + update Lambda code
make terraform.output  # http_api_url — the API base URL
```
Set the Terraform variable `cors_origins` to the deployed frontend origin
(e.g. `https://kanbanminator.vercel.app`). `DEMO_MODE`, `DATABASE_URL`
(SQLite in `/tmp`), and a random `JWT_SECRET_KEY` are set by Terraform.

Frontend — add build env variables in the Vercel dashboard:
- `VITE_DEMO_MODE` = `true`
- `VITE_API_URL` = the `http_api_url` Terraform output (no trailing slash)

No secrets are required anywhere for the demo.

**Real-time updates on Lambda:** API Gateway can't hold a plain WebSocket open
to a Lambda process, so in demo mode the frontend does not open a WebSocket at
all — it polls `GET /api/events` every few seconds for the same broadcast
events (`task_updated`, `tasks_reset`, ...). The backend buffers recent events
in memory per instance. Known limitation: each Lambda execution environment has
its own SQLite file in `/tmp` and its own event buffer, so concurrent visitors
may land on instances with divergent board state. For a portfolio demo this is
acceptable; the client detects a cold start (`reset: true`) and refetches.

## What's Mocked vs Real

### Mocked (No External Services)
- ✅ Google OAuth authentication
- ✅ Bitbucket API (PRs, comments, builds, conflicts)
- ✅ Cursor Agent CLI execution
- ✅ Git operations (clone, push, commit)
- ✅ Bitbucket OAuth flow

### Still Real (Works Normally)
- ✅ SQLite database (tasks, users, settings)
- ✅ Real-time updates (HTTP polling of `/api/events` in demo mode; WebSockets outside it)
- ✅ Drag-and-drop interactions
- ✅ Task state management
- ✅ Undo/redo functionality
- ✅ Settings persistence
- ✅ Quick replies
- ✅ Push queue system

## Implementation Details

### Demo Mode Detection

Backend:
```python
from settings import is_demo_mode

if is_demo_mode():
    return mock_response()
```

Frontend:
```typescript
const isDemoMode = import.meta.env.VITE_DEMO_MODE === 'true';

if (isDemoMode) {
    // Skip OAuth, show demo banner, etc.
}
```

### Key Files Modified

Backend:
- `backend/settings.py` - Added `is_demo_mode()`
- `backend/models.py` - Added `seed_demo_tasks()`
- `backend/database.py` - Auto-seed on init
- `backend/auth.py` - Added `get_demo_user()`, bypass checks
- `backend/main.py` - Demo checks in endpoints
- `backend/services/agent_trigger.py` - Mock responses
- `backend/services/mock_bitbucket.py` - **New file**
- `backend/services/workspace_manager.py` - Skip git ops
- `backend/services/push_queue.py` - Instant processing
- `backend/services/bitbucket_auth.py` - Mock OAuth

Frontend:
- `frontend/src/context/AuthContext.tsx` - Auto-login
- `frontend/src/components/LoginPage.tsx` - Demo message
- `frontend/src/App.tsx` - Demo banner
- `frontend/src/components/SettingsModal.tsx` - Hide Bitbucket section

## Disabling Demo Mode

To run in production mode with real services:

1. Remove or set `DEMO_MODE=false`
2. Configure real environment variables:
   - `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`
   - `BITBUCKET_CLIENT_ID`, `BITBUCKET_CLIENT_SECRET`
   - `ALLOWED_EMAILS` or `ALLOWED_DOMAIN`
   - `ENCRYPTION_KEY`
3. Frontend: Remove `VITE_DEMO_MODE` or set to `false`

## Limitations

Demo mode intentionally limits some features:
- Cannot connect real Bitbucket account
- Cannot trigger actual syncs (returns immediately)
- Cannot execute real git operations
- Cannot run real AI agent
- Demo tasks reset on database recreate

These limitations are by design to create a safe, isolated demo environment.

## Screenshots

(Coming soon: Screenshots of demo mode in action)

## Questions?

- **Q: Can I modify demo tasks?**
  A: Yes! Drag them, approve them, send them back. Changes persist in SQLite until restart.

- **Q: Can I add custom demo tasks?**
  A: Edit `seed_demo_tasks()` in `backend/models.py` and restart the backend.

- **Q: Can I deploy demo mode to production?**
  A: Yes! It's perfect for portfolio sites. Just ensure `DEMO_MODE=true` is set.

- **Q: Will my changes be saved in demo mode?**
  A: Changes persist in the local SQLite database, but demo tasks are re-seeded if the database is deleted.

- **Q: Can I switch between demo and real mode?**
  A: Yes, just change the environment variable and restart. Database persists (separate demo user).
