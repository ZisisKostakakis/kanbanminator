# Kanbanminator

A Kanban board for managing pull request review comments, with AI-assisted code changes.

Kanbanminator syncs unresolved PR comments from Bitbucket into a board, lets you triage each
one as **accept** or **reject**, and hands the accepted ones to an AI agent that proposes a
code change. Nothing reaches the remote until you review the diff and approve it.

## 🚀 Live Demo

[kanbanminator.zisiskostakakis.com](https://kanbanminator.zisiskostakakis.com) — no setup, no
credentials, no account. The demo runs entirely on mocked services.

## Architecture

```mermaid
flowchart LR
    subgraph client [Client]
        UI["React 19 + TypeScript<br/>Vite · Tailwind"]
    end

    subgraph server [Backend]
        API["FastAPI<br/>REST · WebSocket · /api/events"]
        SCHED["Scheduler<br/>periodic sync"]
        PQ["Push Queue<br/>serialized per branch"]
        DB[("SQLite<br/>SQLAlchemy")]
    end

    subgraph external [External Services]
        BB["Bitbucket API<br/>PRs · comments · builds"]
        AGENT["Cursor Agent<br/>+ Bitbucket MCP tools"]
        REPO["Git workspaces<br/>per-user clones"]
    end

    UI -->|"REST"| API
    API -->|"live updates"| UI
    API --> DB
    SCHED -->|"fetch comments"| BB
    SCHED --> API
    API -->|"accepted task"| AGENT
    AGENT -->|"reads context"| BB
    AGENT -->|"edits, does not commit"| REPO
    API -->|"approve"| PQ
    PQ -->|"commit · push"| REPO
    PQ -->|"resolve comment"| BB
```

Real-time updates use a WebSocket (`/ws`) for local development. The hosted demo runs on AWS
Lambda, where API Gateway can't hold a WebSocket open, so the frontend polls `GET /api/events`
for the same broadcast events instead. See [DEMO.md](DEMO.md) for that trade-off in detail.

## Task Lifecycle

Each PR comment becomes a task that moves through the board. `comments` holds reply-only
threads that Bitbucket gives no resolve button, so they never enter the AI flow.

```mermaid
stateDiagram-v2
    [*] --> comments: sync finds reply-only thread
    [*] --> todo: sync finds unresolved comment

    comments --> todo: move to todo
    todo --> comments: move to comments

    todo --> in_progress: accept (AI writes a fix)
    todo --> in_progress: reject (AI drafts a reply)

    in_progress --> review: agent returns proposal
    in_progress --> todo: cancel

    review --> todo: send back
    review --> done: approve → commit · push · resolve

    todo --> archived: archive
    done --> archived: retention cleanup
    archived --> [*]
```

## Approval Flow

Approval is the only step that mutates the remote. It is queued per branch so two tasks on the
same branch can never push concurrently.

```mermaid
sequenceDiagram
    actor Dev as Developer
    participant UI as React UI
    participant API as FastAPI
    participant Q as Push Queue
    participant W as Workspace
    participant BB as Bitbucket

    Dev->>UI: review proposed diff
    Dev->>UI: approve
    UI->>API: POST /api/tasks/{id}/approve
    API->>Q: enqueue (user, repo, branch)
    Note over Q: branch lock — one push at a time
    Q->>W: commit staged changes
    Q->>W: push to PR branch
    W-->>BB: git push
    Q->>BB: resolve the comment thread
    BB-->>Q: ok
    Q-->>API: commit hash
    API-->>UI: task → done
    UI-->>Dev: live update
```

## 🎭 Run the Demo Locally

No credentials required — all external services are mocked.

```bash
# Backend (terminal 1)
cd backend
DEMO_MODE=true uvicorn main:app --reload --port 8000

# Frontend (terminal 2)
cd frontend
VITE_DEMO_MODE=true npm run dev
```

Visit http://localhost:5173. The demo seeds realistic PR comments across every column, with
simulated AI fixes, rejection drafts, and a mock approval workflow.

## Setup

Running against real Bitbucket needs Python 3.11+, Node 18+, and [uv](https://docs.astral.sh/uv/).

### Backend

```bash
uv venv
source .venv/bin/activate
uv pip install -e .

cp .env.example .env   # then fill in the values below

cd backend
uvicorn main:app --reload --port 8000
```

### Frontend

```bash
cd frontend
npm install
npm run dev
```

Or start both at once with `./start-dev.sh`.

## Configuration

Copy `.env.example` to `.env`. Required for real (non-demo) operation:

| Variable | Description |
|----------|-------------|
| `BITBUCKET_WORKSPACE` | Bitbucket workspace name |
| `GOOGLE_CLIENT_ID` | Google OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | Google OAuth client secret |
| `ALLOWED_EMAILS` | Comma-separated allowlist of sign-in emails |
| `JWT_SECRET_KEY` | Secret for signing JWTs |

Notable optional settings — see `.env.example` for the full list:

| Variable | Description |
|----------|-------------|
| `DEMO_MODE` | Mock every external service (default: `false`) |
| `BITBUCKET_CLIENT_ID` / `_SECRET` | Per-user Bitbucket OAuth |
| `BITBUCKET_APP_PASSWORD` | Legacy auth, instead of per-user OAuth |
| `BITBUCKET_REPOSITORIES` | Comma-separated repos to monitor |
| `WORKSPACES_ROOT` | Root for per-user clones (default: `/data/workspaces`) |
| `REPOS_BASE_PATH` | Local repo clones (legacy mode) |
| `ENCRYPTION_KEY` | Encrypts stored OAuth tokens |
| `CORS_ORIGINS` | Allowed frontend origins |

## API

Task actions:

| Method | Endpoint | Description |
|--------|----------|-------------|
| `GET` | `/api/tasks` | All tasks grouped by column |
| `POST` | `/api/tasks/{id}/accept` | Trigger an AI code fix |
| `POST` | `/api/tasks/{id}/reject` | Draft a rejection reply |
| `POST` | `/api/tasks/{id}/approve` | Commit, push, resolve |
| `POST` | `/api/tasks/{id}/send-back` | Return a task to Todo |
| `PUT` | `/api/tasks/{id}/edit` | Edit the proposed changes |
| `GET` | `/api/tasks/{id}/diff` | Diff for a proposal |
| `POST` | `/api/tasks/{id}/undo` | Undo the last state change |

Sync, status, and updates:

| Method | Endpoint | Description |
|--------|----------|-------------|
| `POST` | `/api/sync` | Trigger a Bitbucket sync |
| `GET` | `/api/pr-metadata` | PR conflict and chain info |
| `GET` | `/api/builds` | CI build status |
| `WS` | `/ws` | Real-time updates (local dev) |
| `GET` | `/api/events` | Event polling (serverless demo) |

Interactive docs are at http://localhost:8000/docs when the backend is running.

## Deployment

The hosted demo runs as a container-image Lambda behind an API Gateway HTTP API (Terraform in
`aws_resources/`), with the frontend on Vercel as a static Vite build.

```bash
make terraform.init && make terraform.apply   # provision AWS infrastructure
make deploy                                   # build, push to ECR, update the Lambda
make terraform.output                         # read http_api_url for the frontend
```

Full walkthrough, Vercel variables, and known limitations in [DEMO.md](DEMO.md).

For a self-hosted VM deployment, see [deploy/README.md](deploy/README.md).

## Documentation

- [DEMO.md](DEMO.md) — demo mode architecture and hosted deployment
- [deploy/README.md](deploy/README.md) — self-hosted setup
- [CLAUDE.md](CLAUDE.md) — architecture notes for AI coding agents

## License

[MIT](LICENSE)
