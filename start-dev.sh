#!/bin/bash

# PR Kanban Development Startup Script
# Opens two terminal windows: one for backend, one for frontend

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

echo "Starting PR Kanban in development mode..."
echo "Opening two terminal windows for backend and frontend..."

# Backend command
BACKEND_CMD="cd '$SCRIPT_DIR' && \
  if [ ! -d '.venv' ]; then \
    echo 'Creating virtual environment...' && \
    uv venv && \
    source .venv/bin/activate && \
    uv pip install -e .; \
  else \
    source .venv/bin/activate; \
  fi && \
  cd backend && \
  echo '========================================' && \
  echo 'Backend running on http://localhost:8000' && \
  echo 'API Docs: http://localhost:8000/docs' && \
  echo '========================================' && \
  uvicorn main:app --reload --port 8000"

# Frontend command
FRONTEND_CMD="cd '$SCRIPT_DIR/frontend' && \
  echo '========================================' && \
  echo 'Frontend running on http://localhost:5173' && \
  echo '========================================' && \
  npm run dev"

# Detect OS and open terminals accordingly
if [[ "$OSTYPE" == "darwin"* ]]; then
  # macOS - use Ghostty or Terminal.app
  if [ -d "/Applications/Ghostty.app" ]; then
    # Use Ghostty
    osascript <<EOF
      tell application "Ghostty"
        activate
      end tell
EOF
    # Open backend terminal in Ghostty
    /Applications/Ghostty.app/Contents/MacOS/ghostty -e bash -c "$BACKEND_CMD; exec bash" &
    sleep 0.5
    # Open frontend terminal in Ghostty
    /Applications/Ghostty.app/Contents/MacOS/ghostty -e bash -c "$FRONTEND_CMD; exec bash" &
  else
    # Use default Terminal.app
    osascript <<EOF
      tell application "Terminal"
        activate
        
        -- Open backend terminal
        do script "$BACKEND_CMD"
        set custom title of front window to "PR Kanban - Backend"
        
        -- Open frontend terminal
        do script "$FRONTEND_CMD"
        set custom title of front window to "PR Kanban - Frontend"
      end tell
EOF
  fi
elif [[ "$OSTYPE" == "linux-gnu"* ]]; then
  # Linux - try common terminal emulators
  if command -v gnome-terminal &> /dev/null; then
    gnome-terminal --title="PR Kanban - Backend" -- bash -c "$BACKEND_CMD; exec bash" &
    gnome-terminal --title="PR Kanban - Frontend" -- bash -c "$FRONTEND_CMD; exec bash" &
  elif command -v xterm &> /dev/null; then
    xterm -title "PR Kanban - Backend" -e "$BACKEND_CMD" &
    xterm -title "PR Kanban - Frontend" -e "$FRONTEND_CMD" &
  elif command -v konsole &> /dev/null; then
    konsole --new-tab -p tabtitle="PR Kanban - Backend" -e bash -c "$BACKEND_CMD; exec bash" &
    konsole --new-tab -p tabtitle="PR Kanban - Frontend" -e bash -c "$FRONTEND_CMD; exec bash" &
  else
    echo "No supported terminal emulator found. Please install gnome-terminal, xterm, or konsole."
    exit 1
  fi
else
  echo "Unsupported OS: $OSTYPE"
  echo "Please run backend and frontend manually:"
  echo "  Backend:  cd backend && uvicorn main:app --reload --port 8000"
  echo "  Frontend: cd frontend && npm run dev"
  exit 1
fi

echo ""
echo "=========================================="
echo "PR Kanban development servers starting!"
echo "  Backend:  http://localhost:8000"
echo "  Frontend: http://localhost:5173"
echo "  API Docs: http://localhost:8000/docs"
echo "=========================================="
