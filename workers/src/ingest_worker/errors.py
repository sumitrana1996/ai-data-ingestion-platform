"""Error classes decide what the queue does with a failed job.

| Class            | Handling                                          |
| ---------------- | ------------------------------------------------- |
| TransientError   | Retry with exponential backoff and jitter          |
| AuthError        | Fail the job and pause the source until fixed     |
| ConfigError      | Fail the job, no retry                            |
| any other error  | Treated as transient (bugs and crashes get retried, |
|                  | then fail once max_attempts is used up)           |

Per-item errors (one corrupt file) are not raised: processors count them and
the job ends PARTIAL.
"""


class JobError(Exception):
    code = "job_error"
    retryable = True

    def __init__(self, message: str, *, code: str | None = None) -> None:
        super().__init__(message)
        if code:
            self.code = code


class TransientError(JobError):
    code = "transient_error"
    retryable = True

    def __init__(self, message: str, *, code: str | None = None, retry_after: float | None = None) -> None:
        super().__init__(message, code=code)
        self.retry_after = retry_after


class ConfigError(JobError):
    code = "configuration_error"
    retryable = False


class AuthError(JobError):
    code = "authentication_error"
    retryable = False


class LeaseLostError(Exception):
    """The job was cancelled or another worker took over. Stop without writing."""
