from __future__ import annotations

import base64
import json

import pytest
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, padding, rsa

from ingest_worker.drive_processor import SCOPE, folder_id, sign_assertion
from ingest_worker.errors import ConfigError


def pem(key: rsa.RSAPrivateKey) -> str:
    return key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    ).decode()


def unb64(part: str) -> bytes:
    return base64.urlsafe_b64decode(part + "=" * (-len(part) % 4))


def test_assertion_is_a_verifiable_rs256_jwt_with_the_fixed_token_address() -> None:
    key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    jwt = sign_assertion("bot@proj.iam.gserviceaccount.com", pem(key), "https://oauth2.googleapis.com/token", now=1000)
    header, payload, signature = jwt.split(".")
    assert json.loads(unb64(header)) == {"alg": "RS256", "typ": "JWT"}
    claims = json.loads(unb64(payload))
    assert claims == {
        "iss": "bot@proj.iam.gserviceaccount.com",
        "scope": SCOPE,
        "aud": "https://oauth2.googleapis.com/token",
        "iat": 1000,
        "exp": 4600,
    }
    key.public_key().verify(unb64(signature), f"{header}.{payload}".encode(), padding.PKCS1v15(), hashes.SHA256())


def test_bad_private_keys_are_config_errors() -> None:
    with pytest.raises(ConfigError) as exc:
        sign_assertion("a@b.c", "not a key", "https://x")
    assert exc.value.code == "invalid_private_key"
    ec_key = ec.generate_private_key(ec.SECP256R1()).private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    with pytest.raises(ConfigError):
        sign_assertion("a@b.c", ec_key.decode(), "https://x")


@pytest.mark.parametrize("raw", [None, "", "abc", "has space in it", "x'; drop", "a" * 101, 5])
def test_folder_ids_are_validated_before_they_reach_a_query(raw: object) -> None:
    with pytest.raises(ConfigError):
        folder_id(raw)


def test_valid_folder_id_is_trimmed() -> None:
    assert folder_id(" 1AbC-dEf_ghIJ ") == "1AbC-dEf_ghIJ"
