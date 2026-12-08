import pytest
from cryptography.exceptions import InvalidTag

from ingest_worker.crypto import decrypt_secret

# Produced by the same algorithm as apps/api/src/crypto/credentials-cipher.ts (Node).
KEY = "BwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwcHBwc="
PAYLOAD = (
    "v1.AQEBAQEBAQEBAQEB.PGIlsZ4YxPwZ1phGnrkuVg.DcPo1PPan32Ov7lYL14UE5LZVb9R1hk_ekImARTRQuSj0WvV72Da6zsLajHjDd36_CidICA"
)


def test_decrypts_secrets_written_by_the_api() -> None:
    assert decrypt_secret(PAYLOAD, KEY) == '{"access_key_id":"AKIA","secret_access_key":"s3cr3t"}'


def test_rejects_tampered_ciphertext() -> None:
    tampered = PAYLOAD[:-4] + ("AAAA" if not PAYLOAD.endswith("AAAA") else "BBBB")
    with pytest.raises(InvalidTag):
        decrypt_secret(tampered, KEY)


def test_rejects_wrong_key_length() -> None:
    with pytest.raises(ValueError, match="32 bytes"):
        decrypt_secret(PAYLOAD, "c2hvcnQ=")
