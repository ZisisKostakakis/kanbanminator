#!/bin/bash

# Start Kanbanminator in demo mode
# This script launches both backend and frontend with demo mode enabled

echo "🎭 Starting Kanbanminator in Demo Mode..."
echo ""
echo "This will launch:"
echo "  - Backend on http://localhost:8000"
echo "  - Frontend on http://localhost:5173"
echo ""
echo "No authentication or external services required!"
echo ""

# Check if running in project root
if [ ! -d "backend" ] || [ ! -d "frontend" ]; then
    echo "❌ Error: Please run this script from the project root directory"
    exit 1
fi

# Kill any existing processes on these ports
echo "Checking for existing processes..."
lsof -ti:8000 | xargs kill -9 2>/dev/null || true
lsof -ti:5173 | xargs kill -9 2>/dev/null || true

# Start backend
echo "Starting backend..."
cd backend
export DEMO_MODE=true
export JWT_SECRET_KEY=demo-secret-key-for-portfolio
export BITBUCKET_WORKSPACE=demo-workspace
uvicorn main:app --reload --port 8000 > ../backend-demo.log 2>&1 &
BACKEND_PID=$!
cd ..

# Wait for backend to start
echo "Waiting for backend to start..."
sleep 3

# Start frontend
echo "Starting frontend..."
cd frontend
VITE_DEMO_MODE=true npm run dev > ../frontend-demo.log 2>&1 &
FRONTEND_PID=$!
cd ..

echo ""
echo "✅ Demo mode started!"
echo ""
echo "Backend PID: $BACKEND_PID (logs: backend-demo.log)"
echo "Frontend PID: $FRONTEND_PID (logs: frontend-demo.log)"
echo ""
echo "Visit: http://localhost:5173"
echo ""
echo "Press Ctrl+C to stop both servers"
echo ""

# Wait for Ctrl+C
trap "kill $BACKEND_PID $FRONTEND_PID 2>/dev/null; echo 'Stopped demo mode'; exit" INT
wait
