"""Decrypts connector credentials written by the API (apps/api/src/crypto/credentials-cipher.ts).

Format: "v1.<iv>.<tag>.<ciphertext>", base64url parts, AES-256-GCM.
"""

import base64
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def _b64url(part: str) -> bytes:
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def decrypt_secret(payload: str, key_b64: str) -> str:
    key = base64.b64decode(key_b64)
    if len(key) != 32:
        raise ValueError("CREDENTIALS_ENCRYPTION_KEY must be 32 bytes, base64 encoded")
    version, iv, tag, data = payload.split(".")
    if version != "v1":
        raise ValueError(f"Unsupported ciphertext version: {version}")
    # The cryptography library expects the tag appended to the ciphertext.
    return AESGCM(key).decrypt(_b64url(iv), _b64url(data) + _b64url(tag), None).decode("utf-8")


def encrypt_secret(plaintext: str, key_b64: str) -> str:
    """Seals a secret in the same format the API reads (used when the worker refreshes an OAuth token)."""
    key = base64.b64decode(key_b64)
    if len(key) != 32:
        raise ValueError("CREDENTIALS_ENCRYPTION_KEY must be 32 bytes, base64 encoded")
    iv = os.urandom(12)
    sealed = AESGCM(key).encrypt(iv, plaintext.encode("utf-8"), None)

    def b64(part: bytes) -> str:
        return base64.urlsafe_b64encode(part).rstrip(b"=").decode()

    return f"v1.{b64(iv)}.{b64(sealed[-16:])}.{b64(sealed[:-16])}"
