# Kanbanminator

A Kanban board for managing PR review comments with AI-assisted code changes.

## 🚀 Live Demo

[kanbanminator.zisiskostakakis.com](https://kanbanminator.zisiskostakakis.com) — hosted demo, no setup required.

## 🎭 Run the Demo Locally

Experience Kanbanminator without any setup:

```bash
# Backend (in one terminal)
cd backend
DEMO_MODE=true uvicorn main:app --reload

# Frontend (in another terminal)
cd frontend
VITE_DEMO_MODE=true npm run dev
```

Visit http://localhost:5173 - no authentication required! The demo includes:
- Pre-seeded realistic PR comments
- Fully interactive drag-and-drop
- Simulated AI code fixes and rejection drafts
- Mock approval workflow
- All features explorable without external services

## Architecture

```
┌─────────────────┐     ┌─────────────────┐     ┌─────────────────┐
│   React UI      │────▶│  FastAPI        │────▶│  Bitbucket API  │
│   (Kanban)      │◀────│  Backend        │◀────│                 │
└─────────────────┘     └─────────────────┘     └─────────────────┘
                               │
                               ▼
                        ┌─────────────────┐
                        │  Cursor Agent   │
                        │  (Opus 4.5)     │
                        │  + Bitbucket    │
                        │    MCP Tools    │
                        └─────────────────┘
```

## Workflow

1. **Todo** - New unresolved PR comments appear here
2. **Accept/Reject** - Choose action, AI agent processes
3. **Review** - View proposed changes or rejection draft
4. **Approve** - Commit, push, and resolve the comment

## Setup

### Backend

```bash
# Create virtual environment
uv venv
source .venv/bin/activate

# Install dependencies
uv pip install -e .

# Copy and edit environment variables
cp .env.example .env

# Run the server
cd backend
uvicorn main:app --reload
```

### Frontend

```bash
cd frontend

# Install dependencies
npm install

# Run dev server
npm run dev
```

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/tasks` | Get all tasks by column |
| GET | `/api/tasks/{id}` | Get specific task |
| POST | `/api/tasks/{id}/accept` | Accept and trigger AI fix |
| POST | `/api/tasks/{id}/reject` | Reject and draft response |
| POST | `/api/tasks/{id}/approve` | Commit, push, resolve |
| POST | `/api/tasks/{id}/send-back` | Send back to Todo |
| PUT | `/api/tasks/{id}/edit` | Edit proposed changes |
| POST | `/api/sync` | Trigger Bitbucket sync |
| WS | `/ws` | WebSocket for real-time updates |

## Using with Cursor Agent

When a task is accepted, the system generates a prompt for Cursor Agent:

1. Open the repository in Cursor
2. The agent will use Bitbucket MCP tools (`get_task_context`, etc.)
3. Make changes, stage them (don't commit)
4. Return to Kanban board and approve

## Environment Variables

- `BITBUCKET_USERNAME` - Bitbucket username (default: x-token-auth)
- `BITBUCKET_APP_PASSWORD` - Bitbucket app password
- `BITBUCKET_WORKSPACE` - Bitbucket workspace name
- `REPOS_BASE_PATH` - Local path to repository clones
