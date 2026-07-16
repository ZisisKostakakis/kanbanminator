"""
Authentication module for Google OAuth and JWT token management.
"""

import os
import logging
import secrets
from datetime import datetime, timedelta
from typing import Optional

from fastapi import Depends, HTTPException, status, Request
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from jose import jwt, JWTError
from sqlalchemy.orm import Session
from authlib.integrations.httpx_client import AsyncOAuth2Client

from database import get_db
from models import User, QuickReply, DEFAULT_QUICK_REPLIES

logger = logging.getLogger(__name__)

# JWT Configuration
# No default: a shared fallback secret in a public repo would let anyone forge tokens.
SECRET_KEY = os.getenv("JWT_SECRET_KEY", "")
ALGORITHM = "HS256"
ACCESS_TOKEN_EXPIRE_HOURS = 24 * 7  # 7 days

# Ephemeral signing key, generated on first use in demo mode only.
_DEMO_SECRET_KEY: Optional[str] = None

# Google OAuth Configuration
GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "")
GOOGLE_CLIENT_SECRET = os.getenv("GOOGLE_CLIENT_SECRET", "")
GOOGLE_REDIRECT_URI = os.getenv("GOOGLE_REDIRECT_URI", "http://localhost:8000/api/auth/callback")

# Email domain restriction - restrict login to a specific domain (e.g., "example.com")
# If empty, falls back to ALLOWED_EMAILS list
ALLOWED_DOMAIN = os.getenv("ALLOWED_DOMAIN", "")

# Email allowlist - comma-separated list of allowed email addresses
# Used if ALLOWED_DOMAIN is not set
ALLOWED_EMAILS_RAW = os.getenv("ALLOWED_EMAILS", "")
ALLOWED_EMAILS: set[str] = set(
    email.strip().lower() 
    for email in ALLOWED_EMAILS_RAW.split(",") 
    if email.strip()
)


def is_email_allowed(email: str) -> bool:
    """
    Check if an email is allowed to access the application.

    Priority:
    1. If ALLOWED_DOMAIN is set, check if email ends with @domain
    2. Otherwise, if ALLOWED_EMAILS is set, check if email is in the list
    3. If neither is set, deny — an unconfigured deployment would otherwise
       accept any Google account that reaches the callback.
    """
    email_lower = email.lower().strip()

    # Check domain restriction first
    if ALLOWED_DOMAIN:
        domain = ALLOWED_DOMAIN.lower().strip()
        return email_lower.endswith(f"@{domain}")

    # Fall back to email allowlist
    if ALLOWED_EMAILS:
        return email_lower in ALLOWED_EMAILS

    logger.error(
        "Neither ALLOWED_DOMAIN nor ALLOWED_EMAILS is set; denying %s. "
        "Set one of them to permit sign-in.",
        email_lower,
    )
    return False

# Security
security = HTTPBearer(auto_error=False)


def _get_secret_key() -> str:
    """
    Return the JWT signing key, failing closed if it is not configured.

    In demo mode there is no real data to protect and no credentials are
    required, so an ephemeral per-process key is generated instead.
    """
    global _DEMO_SECRET_KEY
    from settings import is_demo_mode

    if SECRET_KEY:
        return SECRET_KEY

    if is_demo_mode():
        if _DEMO_SECRET_KEY is None:
            _DEMO_SECRET_KEY = secrets.token_urlsafe(64)
        return _DEMO_SECRET_KEY

    raise RuntimeError(
        "JWT_SECRET_KEY is not set. Generate one with: "
        "python -c \"import secrets; print(secrets.token_urlsafe(64))\""
    )


def create_access_token(user_id: str, email: str) -> str:
    """Create a JWT access token."""
    expire = datetime.utcnow() + timedelta(hours=ACCESS_TOKEN_EXPIRE_HOURS)
    payload = {
        "sub": user_id,
        "email": email,
        "exp": expire,
        "iat": datetime.utcnow(),
    }
    return jwt.encode(payload, _get_secret_key(), algorithm=ALGORITHM)


def decode_access_token(token: str) -> Optional[dict]:
    """Decode and validate a JWT access token."""
    try:
        payload = jwt.decode(token, _get_secret_key(), algorithms=[ALGORITHM])
        return payload
    except JWTError as e:
        logger.warning(f"JWT decode error: {e}")
        return None


async def get_current_user(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    db: Session = Depends(get_db),
) -> User:
    """
    Get the current authenticated user from the JWT token.
    Raises HTTPException if not authenticated.
    """
    from settings import is_demo_mode

    # Demo mode: bypass authentication
    if is_demo_mode():
        return get_demo_user(db)

    if not credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Not authenticated",
            headers={"WWW-Authenticate": "Bearer"},
        )

    payload = decode_access_token(credentials.credentials)
    if not payload:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Invalid or expired token",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user_id = payload.get("sub")
    user = db.query(User).filter(User.id == user_id).first()

    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="User not found",
            headers={"WWW-Authenticate": "Bearer"},
        )

    return user


async def get_current_user_optional(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security),
    db: Session = Depends(get_db),
) -> Optional[User]:
    """
    Get the current user if authenticated, otherwise return None.
    Used for endpoints that work with or without authentication.
    """
    from settings import is_demo_mode

    # Demo mode: return demo user
    if is_demo_mode():
        return get_demo_user(db)

    if not credentials:
        return None

    payload = decode_access_token(credentials.credentials)
    if not payload:
        return None

    user_id = payload.get("sub")
    return db.query(User).filter(User.id == user_id).first()


def get_google_oauth_client() -> AsyncOAuth2Client:
    """Create a Google OAuth2 client."""
    return AsyncOAuth2Client(
        client_id=GOOGLE_CLIENT_ID,
        client_secret=GOOGLE_CLIENT_SECRET,
        redirect_uri=GOOGLE_REDIRECT_URI,
    )


async def get_google_user_info(access_token: str) -> dict:
    """Fetch user info from Google using the access token."""
    import httpx
    
    async with httpx.AsyncClient() as client:
        response = await client.get(
            "https://www.googleapis.com/oauth2/v2/userinfo",
            headers={"Authorization": f"Bearer {access_token}"},
        )
        response.raise_for_status()
        return response.json()


def create_default_quick_replies(db: Session, user_id: str) -> None:
    """Create default quick replies for a new user."""
    for qr_data in DEFAULT_QUICK_REPLIES:
        quick_reply = QuickReply(
            user_id=user_id,
            label=qr_data["label"],
            message=qr_data["message"],
            action=qr_data["action"],
            order=qr_data["order"],
        )
        db.add(quick_reply)
    db.commit()
    logger.info(f"Created default quick replies for user {user_id}")


def get_demo_user(db: Session) -> User:
    """Get or create the demo user for demo mode."""
    demo_email = "demo@kanbanminator.app"
    demo_user = db.query(User).filter(User.email == demo_email).first()

    if not demo_user:
        demo_user = User(
            id="demo-user-id",
            google_id="demo-google-id",
            email=demo_email,
            name="Demo User",
            picture=None,
        )
        db.add(demo_user)
        db.commit()
        db.refresh(demo_user)

        # Create default quick replies
        create_default_quick_replies(db, demo_user.id)

    return demo_user


class EmailNotAllowedError(Exception):
    """Raised when a user's email is not in the allowlist."""
    pass


def get_or_create_user(db: Session, google_user_info: dict) -> tuple[User, bool]:
    """
    Get an existing user or create a new one from Google user info.
    Returns (user, is_new_user).
    
    Raises EmailNotAllowedError if the email is not in the allowlist.
    """
    google_id = google_user_info["id"]
    email = google_user_info["email"]
    
    # Check email allowlist
    if not is_email_allowed(email):
        logger.warning(f"Login attempt from non-allowed email: {email}")
        raise EmailNotAllowedError(f"Email {email} is not authorized to access this application")
    
    # Check if user exists
    user = db.query(User).filter(User.google_id == google_id).first()
    
    if user:
        # Update last login
        user.last_login = datetime.utcnow()
        user.name = google_user_info.get("name", email)
        user.picture = google_user_info.get("picture")
        db.commit()
        return user, False
    
    # Create new user
    user = User(
        google_id=google_id,
        email=email,
        name=google_user_info.get("name", email),
        picture=google_user_info.get("picture"),
    )
    db.add(user)
    db.commit()
    db.refresh(user)
    
    # Create default quick replies for new user
    create_default_quick_replies(db, user.id)
    
    logger.info(f"Created new user: {email}")
    return user, True
