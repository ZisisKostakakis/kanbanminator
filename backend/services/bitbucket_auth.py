"""
Bitbucket OAuth 2.0 authentication service.

Handles the OAuth flow for connecting user Bitbucket accounts to the application.
Uses OAuth 2.0 with refresh tokens for long-term access.
"""

import os
import logging
from datetime import datetime, timedelta
from typing import Optional, Tuple
import httpx
from sqlalchemy.orm import Session

from models import User
from services.encryption import encrypt, decrypt, is_encryption_configured

logger = logging.getLogger(__name__)

# Bitbucket OAuth Configuration
BITBUCKET_CLIENT_ID = os.getenv("BITBUCKET_CLIENT_ID", "")
BITBUCKET_CLIENT_SECRET = os.getenv("BITBUCKET_CLIENT_SECRET", "")
BITBUCKET_REDIRECT_URI = os.getenv("BITBUCKET_REDIRECT_URI", "http://localhost:8000/api/bitbucket/callback")

# Bitbucket OAuth endpoints
BITBUCKET_AUTH_URL = "https://bitbucket.org/site/oauth2/authorize"
BITBUCKET_TOKEN_URL = "https://bitbucket.org/site/oauth2/access_token"
BITBUCKET_USER_URL = "https://api.bitbucket.org/2.0/user"

# Token expiration buffer (refresh 5 minutes before expiry)
TOKEN_EXPIRY_BUFFER = timedelta(minutes=5)


class BitbucketOAuthError(Exception):
    """Raised when Bitbucket OAuth fails."""
    pass


def get_authorization_url(state: Optional[str] = None) -> str:
    """
    Generate the Bitbucket OAuth authorization URL.

    Args:
        state: Optional state parameter for CSRF protection

    Returns:
        The URL to redirect the user to for authorization
    """
    from settings import is_demo_mode

    # Demo mode: return dummy URL
    if is_demo_mode():
        return "https://demo.kanbanminator.app/demo-oauth"

    if not BITBUCKET_CLIENT_ID:
        raise BitbucketOAuthError("Bitbucket OAuth not configured. Set BITBUCKET_CLIENT_ID.")

    params = {
        "client_id": BITBUCKET_CLIENT_ID,
        "response_type": "code",
    }

    if state:
        params["state"] = state

    query_string = "&".join(f"{k}={v}" for k, v in params.items())
    return f"{BITBUCKET_AUTH_URL}?{query_string}"


async def exchange_code_for_tokens(code: str) -> dict:
    """
    Exchange the authorization code for access and refresh tokens.

    Args:
        code: The authorization code from the OAuth callback

    Returns:
        Dict containing access_token, refresh_token, expires_in, etc.
    """
    from settings import is_demo_mode

    # Demo mode: return fake tokens
    if is_demo_mode():
        return {
            "access_token": "demo_access_token",
            "refresh_token": "demo_refresh_token",
            "expires_in": 7200,
            "token_type": "bearer",
        }

    if not BITBUCKET_CLIENT_ID or not BITBUCKET_CLIENT_SECRET:
        raise BitbucketOAuthError("Bitbucket OAuth not configured.")

    async with httpx.AsyncClient() as client:
        response = await client.post(
            BITBUCKET_TOKEN_URL,
            data={
                "grant_type": "authorization_code",
                "code": code,
            },
            auth=(BITBUCKET_CLIENT_ID, BITBUCKET_CLIENT_SECRET),
        )
        
        if response.status_code != 200:
            error_data = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
            error_msg = error_data.get("error_description", response.text)
            raise BitbucketOAuthError(f"Failed to exchange code for tokens: {error_msg}")
        
        return response.json()


async def refresh_access_token(refresh_token: str) -> dict:
    """
    Refresh the access token using the refresh token.
    
    Args:
        refresh_token: The refresh token
        
    Returns:
        Dict containing new access_token, refresh_token, expires_in, etc.
    """
    if not BITBUCKET_CLIENT_ID or not BITBUCKET_CLIENT_SECRET:
        raise BitbucketOAuthError("Bitbucket OAuth not configured.")
    
    async with httpx.AsyncClient() as client:
        response = await client.post(
            BITBUCKET_TOKEN_URL,
            data={
                "grant_type": "refresh_token",
                "refresh_token": refresh_token,
            },
            auth=(BITBUCKET_CLIENT_ID, BITBUCKET_CLIENT_SECRET),
        )
        
        if response.status_code != 200:
            error_data = response.json() if response.headers.get("content-type", "").startswith("application/json") else {}
            error_msg = error_data.get("error_description", response.text)
            raise BitbucketOAuthError(f"Failed to refresh token: {error_msg}")
        
        return response.json()


async def get_bitbucket_user_info(access_token: str) -> dict:
    """
    Get the Bitbucket user info using the access token.
    
    Args:
        access_token: The Bitbucket access token
        
    Returns:
        Dict containing user info (account_id, username, display_name, etc.)
    """
    async with httpx.AsyncClient() as client:
        response = await client.get(
            BITBUCKET_USER_URL,
            headers={"Authorization": f"Bearer {access_token}"},
        )
        
        if response.status_code != 200:
            raise BitbucketOAuthError(f"Failed to get user info: {response.text}")
        
        return response.json()


def store_bitbucket_tokens(
    db: Session,
    user: User,
    access_token: str,
    refresh_token: str,
    expires_in: int,
    account_id: str,
    username: str,
) -> None:
    """
    Store encrypted Bitbucket tokens in the user record.
    
    Args:
        db: Database session
        user: User model instance
        access_token: Bitbucket access token
        refresh_token: Bitbucket refresh token
        expires_in: Token expiration time in seconds
        account_id: Bitbucket account ID
        username: Bitbucket username/display name
    """
    if not is_encryption_configured():
        raise BitbucketOAuthError(
            "Encryption not configured. Set ENCRYPTION_KEY environment variable."
        )
    
    user.bitbucket_access_token = encrypt(access_token)  # type: ignore[assignment]
    user.bitbucket_refresh_token = encrypt(refresh_token)  # type: ignore[assignment]
    user.bitbucket_token_expires_at = datetime.utcnow() + timedelta(seconds=expires_in)  # type: ignore[assignment]
    user.bitbucket_account_id = account_id  # type: ignore[assignment]
    user.bitbucket_username = username  # type: ignore[assignment]
    
    db.commit()
    logger.info(f"Stored Bitbucket tokens for user {user.email}")


def clear_bitbucket_tokens(db: Session, user: User) -> None:
    """
    Clear Bitbucket tokens from the user record (disconnect).
    
    Args:
        db: Database session
        user: User model instance
    """
    user.bitbucket_access_token = None  # type: ignore[assignment]
    user.bitbucket_refresh_token = None  # type: ignore[assignment]
    user.bitbucket_token_expires_at = None  # type: ignore[assignment]
    user.bitbucket_account_id = None  # type: ignore[assignment]
    user.bitbucket_username = None  # type: ignore[assignment]
    
    db.commit()
    logger.info(f"Cleared Bitbucket tokens for user {user.email}")


async def get_valid_access_token(db: Session, user: User) -> Optional[str]:
    """
    Get a valid Bitbucket access token for the user, refreshing if necessary.

    Args:
        db: Database session
        user: User model instance

    Returns:
        Valid access token, or None if not connected

    Raises:
        BitbucketOAuthError: If token refresh fails
    """
    from settings import is_demo_mode

    # Demo mode: return fake token
    if is_demo_mode():
        return "demo_access_token"

    if not user.bitbucket_access_token:
        return None

    # Check if token needs refresh
    needs_refresh = (
        not user.bitbucket_token_expires_at or
        datetime.utcnow() >= user.bitbucket_token_expires_at - TOKEN_EXPIRY_BUFFER
    )
    
    if needs_refresh:
        if not user.bitbucket_refresh_token:
            logger.warning(f"User {user.email} has no refresh token, clearing connection")
            clear_bitbucket_tokens(db, user)
            return None
        
        try:
            refresh_token = decrypt(str(user.bitbucket_refresh_token))
            token_data = await refresh_access_token(refresh_token)
            
            # Update stored tokens
            user.bitbucket_access_token = encrypt(token_data["access_token"])  # type: ignore[assignment]
            user.bitbucket_refresh_token = encrypt(token_data["refresh_token"])  # type: ignore[assignment]
            user.bitbucket_token_expires_at = datetime.utcnow() + timedelta(  # type: ignore[assignment]
                seconds=token_data.get("expires_in", 7200)
            )
            db.commit()
            
            logger.info(f"Refreshed Bitbucket token for user {user.email}")
            return token_data["access_token"]
            
        except Exception as e:
            logger.error(f"Failed to refresh token for user {user.email}: {e}")
            # Clear invalid tokens
            clear_bitbucket_tokens(db, user)
            raise BitbucketOAuthError(f"Failed to refresh Bitbucket token: {e}")
    
    # Return decrypted access token
    return decrypt(str(user.bitbucket_access_token))


async def connect_bitbucket_account(
    db: Session,
    user: User,
    code: str,
) -> Tuple[str, str]:
    """
    Complete the Bitbucket OAuth flow and store tokens.
    
    Args:
        db: Database session
        user: User model instance
        code: Authorization code from OAuth callback
        
    Returns:
        Tuple of (account_id, username)
    """
    # Exchange code for tokens
    token_data = await exchange_code_for_tokens(code)
    access_token = token_data["access_token"]
    refresh_token = token_data["refresh_token"]
    expires_in = token_data.get("expires_in", 7200)  # Default 2 hours
    
    # Get user info
    user_info = await get_bitbucket_user_info(access_token)
    account_id = user_info.get("account_id", user_info.get("uuid", ""))
    username = user_info.get("display_name", user_info.get("username", ""))
    
    # Store tokens
    store_bitbucket_tokens(
        db=db,
        user=user,
        access_token=access_token,
        refresh_token=refresh_token,
        expires_in=expires_in,
        account_id=account_id,
        username=username,
    )
    
    return account_id, username


def is_bitbucket_oauth_configured() -> bool:
    """Check if Bitbucket OAuth is properly configured."""
    return bool(BITBUCKET_CLIENT_ID and BITBUCKET_CLIENT_SECRET)
