import os
import socket

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


def _default_worker_id() -> str:
    return f"{socket.gethostname()}-{os.getpid()}"


class Settings(BaseSettings):
    """Read from environment variables (and a local .env file in development)."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    database_url: str = Field(alias="DATABASE_URL")
    credentials_encryption_key: str = Field(default="", alias="CREDENTIALS_ENCRYPTION_KEY")
    worker_id: str = Field(default_factory=_default_worker_id, alias="WORKER_ID")
    concurrency: int = Field(default=2, ge=1, le=64, alias="WORKER_CONCURRENCY")
    lease_seconds: int = Field(default=120, ge=15, alias="WORKER_LEASE_SECONDS")
    poll_interval_seconds: float = Field(default=2.0, gt=0, alias="WORKER_POLL_INTERVAL_SECONDS")
    scheduler_interval_seconds: float = Field(default=30.0, gt=0, alias="WORKER_SCHEDULER_INTERVAL_SECONDS")
    log_level: str = Field(default="INFO", alias="LOG_LEVEL")
    embeddings_provider: str = Field(default="openai", pattern="^(openai|fake)$", alias="EMBEDDINGS_PROVIDER")
    openai_api_key: str = Field(default="", alias="OPENAI_API_KEY")
    embedding_model: str = Field(default="text-embedding-3-small", alias="EMBEDDING_MODEL")
    embedding_dimensions: int = Field(default=1536, ge=8, le=2000, alias="EMBEDDING_DIMENSIONS")
    max_file_mb: int = Field(default=100, ge=1, le=2048, alias="MAX_FILE_MB")
    # Default cap on indexed documents per organization. 0 means unlimited; organization_quotas overrides it.
    quota_max_documents: int = Field(default=0, ge=0, alias="QUOTA_MAX_DOCUMENTS")
    # Local development only: lets Postgres sources point at private addresses such as localhost.
    allow_private_hosts: bool = Field(default=False, alias="ALLOW_PRIVATE_HOSTS")
