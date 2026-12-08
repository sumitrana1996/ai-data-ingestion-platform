import signal
import threading
from types import FrameType

from psycopg_pool import ConnectionPool

from .config import Settings
from .log_config import configure_logging
from .processing import build_processor_factory
from .runner import Worker


def main() -> None:
    settings = Settings()  # type: ignore[call-arg]  # values come from the environment
    configure_logging(settings.log_level)
    shutdown = threading.Event()

    def stop(signum: int, _frame: FrameType | None) -> None:
        # ECS sends SIGTERM and waits (stopTimeout) before SIGKILL; current jobs finish,
        # and anything cut off is recovered through lease expiry.
        shutdown.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)

    pool = ConnectionPool(settings.database_url, min_size=1, max_size=settings.concurrency * 2 + 2, open=True)
    try:
        Worker(settings, pool, processor_factory=build_processor_factory(settings, pool)).serve(shutdown)
    finally:
        pool.close()


if __name__ == "__main__":
    main()
