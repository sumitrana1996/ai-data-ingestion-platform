"""Decrypts connector credentials written by the API (apps/api/src/crypto/credentials-cipher.ts).

Format: "v1.<iv>.<tag>.<ciphertext>", base64url parts, AES-256-GCM.
"""

import base64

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
