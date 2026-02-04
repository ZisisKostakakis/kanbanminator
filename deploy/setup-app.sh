#!/bin/bash
# PR Kanban Application Setup Script
# Run as the prkanban user

set -e

APP_DIR="/opt/pr-kanban"
cd $APP_DIR

echo "============================================"
echo "Setting up PR Kanban Application"
echo "============================================"

# Check .env exists
if [ ! -f ".env" ]; then
    echo "ERROR: .env file not found!"
    echo "Copy .env.example to .env and configure it first."
    exit 1
fi

# Create Python virtual environment
echo "[1/4] Creating Python virtual environment..."
python3.11 -m venv venv
source venv/bin/activate

# Install Python dependencies
echo "[2/4] Installing Python dependencies..."
pip install --upgrade pip
pip install -e .

# Install frontend dependencies and build
echo "[3/4] Building frontend..."
cd frontend
npm install
npm run build
cd ..

# Initialize database
echo "[4/4] Initializing database..."
python -c "from backend.database import init_db; init_db()"

echo ""
echo "============================================"
echo "Application setup complete!"
echo "============================================"
echo ""
echo "Start the service with:"
echo "  sudo systemctl start pr-kanban"
echo ""
echo "View logs with:"
echo "  sudo journalctl -u pr-kanban -f"
echo "============================================"
