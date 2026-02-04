#!/bin/bash
# PR Kanban EC2 Installation Script
# Run as root or with sudo

set -e

echo "============================================"
echo "PR Kanban EC2 Installation"
echo "============================================"

# Check if running as root
if [ "$EUID" -ne 0 ]; then
    echo "Please run as root or with sudo"
    exit 1
fi

# Variables
APP_USER="prkanban"
APP_DIR="/opt/pr-kanban"
DATA_DIR="/data"
WORKSPACES_DIR="/data/workspaces"

# Update system
echo "[1/7] Updating system..."
apt update && apt upgrade -y

# Install dependencies
echo "[2/7] Installing dependencies..."
apt install -y \
    python3.11 \
    python3.11-venv \
    python3-pip \
    nodejs \
    npm \
    nginx \
    git \
    certbot \
    python3-certbot-nginx

# Create application user
echo "[3/7] Creating application user..."
if ! id "$APP_USER" &>/dev/null; then
    useradd -m -s /bin/bash $APP_USER
fi

# Create directories
echo "[4/7] Creating directories..."
mkdir -p $DATA_DIR
mkdir -p $WORKSPACES_DIR
mkdir -p $APP_DIR
chown -R $APP_USER:$APP_USER $DATA_DIR $APP_DIR

# Install cursor-agent globally
echo "[5/7] Installing cursor-agent..."
npm install -g @anthropics/cursor-agent || echo "cursor-agent installation failed - install manually"

# Create systemd service
echo "[6/7] Creating systemd service..."
cat > /etc/systemd/system/pr-kanban.service << 'EOF'
[Unit]
Description=PR Kanban Backend
After=network.target

[Service]
Type=simple
User=prkanban
Group=prkanban
WorkingDirectory=/opt/pr-kanban
Environment="PATH=/opt/pr-kanban/venv/bin:/usr/local/bin:/usr/bin"
EnvironmentFile=/opt/pr-kanban/.env
ExecStart=/opt/pr-kanban/venv/bin/python -m uvicorn backend.main:app --host 127.0.0.1 --port 8000
Restart=always
RestartSec=3
StandardOutput=journal
StandardError=journal

[Install]
WantedBy=multi-user.target
EOF

systemctl daemon-reload

echo "[7/7] Installation complete!"
echo ""
echo "============================================"
echo "Next Steps:"
echo "============================================"
echo "1. Copy application files to $APP_DIR"
echo "2. Create .env file from .env.example"
echo "3. Run setup-app.sh to install Python/Node dependencies"
echo "4. Configure nginx with your domain"
echo "5. Set up SSL with: certbot --nginx -d your-domain.com"
echo "6. Start the service: systemctl start pr-kanban"
echo "============================================"
