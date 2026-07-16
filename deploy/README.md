# EC2 Deployment Guide (Alternative)

This guide covers deploying Kanbanminator as a self-hosted, multi-tenant application on a single AWS EC2 instance. This is an alternative to the Lambda + Vercel serverless deployment (see `aws_resources/` for that setup) — use this if you want a persistent server with local disk-backed workspaces instead of a serverless architecture.

Replace all placeholder values (`example-workspace`, `your-domain.com`, etc.) with your own.

## Architecture Overview

```
┌─────────────────────────────────────────────────────────────┐
│                       EC2 Instance                           │
│                                                             │
│  ┌──────────────────┐    ┌────────────────────────────────┐│
│  │     Nginx        │    │       Application              ││
│  │  (Reverse Proxy) │───▶│  ┌──────────┐ ┌─────────────┐  ││
│  │  SSL Termination │    │  │ FastAPI  │ │ React (Vite)│  ││
│  └──────────────────┘    │  │ :8000    │ │   :5173     │  ││
│                          │  └──────────┘ └─────────────┘  ││
│                          └────────────────────────────────┘│
│                                                             │
│  ┌────────────────────────────────────────────────────────┐│
│  │                   /data (EBS Volume)                   ││
│  │  ├── workspaces/     (per-user repo clones)           ││
│  │  │   ├── user-uuid-1/repos/                           ││
│  │  │   └── user-uuid-2/repos/                           ││
│  │  └── pr_kanban.db    (SQLite database)                ││
│  └────────────────────────────────────────────────────────┘│
└─────────────────────────────────────────────────────────────┘
```

## Prerequisites

- AWS EC2 instance (Ubuntu 22.04 LTS recommended)
- Domain name pointing to the EC2 instance
- Google OAuth credentials (for user authentication)
- Bitbucket OAuth Consumer (for Bitbucket integration)

## Step 1: Launch EC2 Instance

1. Launch an EC2 instance:
   - AMI: Ubuntu 22.04 LTS
   - Instance type: t3.medium or larger (for cursor-agent)
   - Storage: 30GB root + 100GB EBS for /data

2. Configure Security Group:
   - SSH (22) - Your IP
   - HTTP (80) - 0.0.0.0/0
   - HTTPS (443) - 0.0.0.0/0

3. Attach EBS volume for /data

## Step 2: Initial Server Setup

SSH into the server and run:

```bash
# Update system
sudo apt update && sudo apt upgrade -y

# Install dependencies
sudo apt install -y python3.11 python3.11-venv python3-pip nodejs npm nginx git

# Create application user
sudo useradd -m -s /bin/bash prkanban
sudo usermod -aG sudo prkanban

# Mount data volume
sudo mkdir -p /data
sudo mkfs.ext4 /dev/xvdf  # Replace with your EBS device
echo '/dev/xvdf /data ext4 defaults,nofail 0 2' | sudo tee -a /etc/fstab
sudo mount /data

# Create directories
sudo mkdir -p /data/workspaces
sudo mkdir -p /opt/pr-kanban
sudo chown -R prkanban:prkanban /data /opt/pr-kanban
```

## Step 3: Install Application

```bash
# Switch to prkanban user
sudo su - prkanban
cd /opt/pr-kanban

# Clone repository (or copy files)
git clone https://github.com/example-workspace/pr-kanban.git .

# Create Python virtual environment
python3.11 -m venv venv
source venv/bin/activate

# Install Python dependencies
pip install -e .

# Install frontend dependencies
cd frontend
npm install
npm run build
cd ..

# Install cursor-agent globally
sudo npm install -g @anthropics/cursor-agent
```

## Step 4: Configure Environment

```bash
# Copy and edit environment file
cp .env.example .env
nano .env
```

Required environment variables for production:

```bash
# Bitbucket
BITBUCKET_WORKSPACE=example-workspace
BITBUCKET_CLIENT_ID=your_bitbucket_oauth_key
BITBUCKET_CLIENT_SECRET=your_bitbucket_oauth_secret
BITBUCKET_REDIRECT_URI=https://your-domain.com/api/bitbucket/callback
BITBUCKET_REPOSITORIES=service-a,service-b,service-c,service-d,service-e,service-f

# Google OAuth
GOOGLE_CLIENT_ID=your_google_client_id
GOOGLE_CLIENT_SECRET=your_google_client_secret
GOOGLE_REDIRECT_URI=https://your-domain.com/api/auth/callback

# Domain restriction
ALLOWED_DOMAIN=example-workspace.com

# Security (generate these!)
JWT_SECRET_KEY=<generate with: python -c "import secrets; print(secrets.token_urlsafe(32))">
ENCRYPTION_KEY=<generate with: python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())">

# Paths
WORKSPACES_ROOT=/data/workspaces
FRONTEND_URL=https://your-domain.com
```

## Step 5: Create Systemd Service

```bash
sudo nano /etc/systemd/system/pr-kanban.service
```

```ini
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

[Install]
WantedBy=multi-user.target
```

Enable and start:

```bash
sudo systemctl daemon-reload
sudo systemctl enable pr-kanban
sudo systemctl start pr-kanban
```

## Step 6: Configure Nginx

```bash
sudo nano /etc/nginx/sites-available/pr-kanban
```

```nginx
server {
    listen 80;
    server_name your-domain.com;
    
    # Redirect to HTTPS
    return 301 https://$server_name$request_uri;
}

server {
    listen 443 ssl http2;
    server_name your-domain.com;
    
    # SSL certificates (use Let's Encrypt)
    ssl_certificate /etc/letsencrypt/live/your-domain.com/fullchain.pem;
    ssl_certificate_key /etc/letsencrypt/live/your-domain.com/privkey.pem;
    
    # SSL settings
    ssl_protocols TLSv1.2 TLSv1.3;
    ssl_ciphers ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-GCM-SHA256;
    ssl_prefer_server_ciphers off;
    
    # Frontend static files
    location / {
        root /opt/pr-kanban/frontend/dist;
        try_files $uri $uri/ /index.html;
    }
    
    # API proxy
    location /api {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 300s;
    }
    
    # WebSocket proxy
    location /ws {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host $host;
        proxy_read_timeout 86400s;
    }
    
    # Health check
    location /health {
        proxy_pass http://127.0.0.1:8000;
    }
}
```

Enable and start:

```bash
sudo ln -s /etc/nginx/sites-available/pr-kanban /etc/nginx/sites-enabled/
sudo rm /etc/nginx/sites-enabled/default
sudo nginx -t
sudo systemctl restart nginx
```

## Step 7: SSL Certificate (Let's Encrypt)

```bash
sudo apt install certbot python3-certbot-nginx
sudo certbot --nginx -d your-domain.com
```

## Step 8: Setup OAuth Consumers

### Google OAuth

1. Go to [Google Cloud Console](https://console.cloud.google.com/)
2. Create or select a project
3. Go to "APIs & Services" > "OAuth consent screen"
4. Configure for Internal (Google Workspace) or External
5. Go to "Credentials" > "Create Credentials" > "OAuth client ID"
6. Add authorized redirect URI: `https://your-domain.com/api/auth/callback`

### Bitbucket OAuth

1. Go to your Bitbucket workspace settings:
   `https://bitbucket.org/example-workspace/workspace/settings/oauth-consumers/`
2. Click "Add consumer"
3. Configure:
   - Name: PR Kanban
   - Callback URL: `https://your-domain.com/api/bitbucket/callback`
   - Permissions: Account (Read), Repositories (Read), Pull requests (Read, Write)
4. Copy Key and Secret

## Verification

1. Visit `https://your-domain.com`
2. Sign in with your @example-workspace.com Google account
3. Go to Settings > Account > Connect Bitbucket
4. Authorize with Bitbucket (uses your Google SSO)
5. Start syncing PRs

## Maintenance

### View logs

```bash
sudo journalctl -u pr-kanban -f
```

### Restart service

```bash
sudo systemctl restart pr-kanban
```

### Update application

```bash
cd /opt/pr-kanban
git pull
source venv/bin/activate
pip install -e .
cd frontend && npm install && npm run build && cd ..
sudo systemctl restart pr-kanban
```

### Backup database

```bash
cp /data/pr_kanban.db /data/pr_kanban.db.backup
```

## Troubleshooting

### Users can't log in

- Check `ALLOWED_DOMAIN` is set to `example-workspace.com`
- Verify Google OAuth redirect URI matches
- Check logs: `sudo journalctl -u pr-kanban -n 100`

### Bitbucket connection fails

- Verify Bitbucket OAuth Consumer callback URL
- Check `ENCRYPTION_KEY` is set
- Ensure user is a member of the Bitbucket workspace

### cursor-agent not working

- Verify cursor-agent is installed: `which cursor-agent`
- Check PATH in systemd service
- View agent logs in task details
