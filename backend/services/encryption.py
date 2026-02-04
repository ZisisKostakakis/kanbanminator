"""
Encryption utilities for securely storing OAuth tokens and sensitive data.

Uses Fernet symmetric encryption from the cryptography library.
The encryption key should be stored securely in environment variables.
"""

import os
import logging
from typing import Optional
from cryptography.fernet import Fernet, InvalidToken

logger = logging.getLogger(__name__)

# Encryption key from environment - generate with:
# python -c "from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())"
ENCRYPTION_KEY = os.getenv("ENCRYPTION_KEY", "")

# Lazy-initialized Fernet instance
_fernet: Optional[Fernet] = None


def _get_fernet() -> Fernet:
    """Get or create the Fernet encryption instance."""
    global _fernet
    
    if _fernet is None:
        if not ENCRYPTION_KEY:
            raise ValueError(
                "ENCRYPTION_KEY environment variable is not set. "
                "Generate one with: python -c \"from cryptography.fernet import Fernet; print(Fernet.generate_key().decode())\""
            )
        try:
            _fernet = Fernet(ENCRYPTION_KEY.encode())
        except Exception as e:
            raise ValueError(f"Invalid ENCRYPTION_KEY: {e}")
    
    return _fernet


def encrypt(plaintext: str) -> str:
    """
    Encrypt a plaintext string and return the encrypted value as a string.
    
    Args:
        plaintext: The string to encrypt
        
    Returns:
        Encrypted string (base64-encoded)
        
    Raises:
        ValueError: If encryption key is not configured
    """
    if not plaintext:
        return ""
    
    fernet = _get_fernet()
    encrypted = fernet.encrypt(plaintext.encode())
    return encrypted.decode()


def decrypt(ciphertext: str) -> str:
    """
    Decrypt an encrypted string and return the plaintext.
    
    Args:
        ciphertext: The encrypted string (base64-encoded)
        
    Returns:
        Decrypted plaintext string
        
    Raises:
        ValueError: If encryption key is not configured or decryption fails
    """
    if not ciphertext:
        return ""
    
    fernet = _get_fernet()
    try:
        decrypted = fernet.decrypt(ciphertext.encode())
        return decrypted.decode()
    except InvalidToken:
        logger.error("Failed to decrypt value - invalid token or wrong key")
        raise ValueError("Failed to decrypt value - token may be corrupted or key may have changed")


def is_encryption_configured() -> bool:
    """Check if encryption is properly configured."""
    if not ENCRYPTION_KEY:
        return False
    
    try:
        _get_fernet()
        return True
    except ValueError:
        return False


def generate_encryption_key() -> str:
    """Generate a new Fernet encryption key (for setup purposes)."""
    return Fernet.generate_key().decode()
