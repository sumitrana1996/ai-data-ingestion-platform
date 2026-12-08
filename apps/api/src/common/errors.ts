import { HttpStatus } from '@nestjs/common';

/**
 * The one error type handlers throw. The exception filter turns it into
 * {"error": {"code", "message", "request_id", "details"?}}.
 * `code` is stable and documented; `message` is for humans.
 */
export class ApiError extends Error {
  constructor(
    readonly status: HttpStatus,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }

  static badRequest(message: string, details?: unknown): ApiError {
    return new ApiError(HttpStatus.BAD_REQUEST, 'validation_error', message, details);
  }
  static unauthorized(message = 'Missing or invalid credentials'): ApiError {
    return new ApiError(HttpStatus.UNAUTHORIZED, 'unauthorized', message);
  }
  static forbidden(message = 'You do not have permission for this action'): ApiError {
    return new ApiError(HttpStatus.FORBIDDEN, 'forbidden', message);
  }
  /** Also used for resources in another tenant, so existence is never leaked. */
  static notFound(resource: string): ApiError {
    return new ApiError(HttpStatus.NOT_FOUND, 'not_found', `${resource} not found`);
  }
  static conflict(code: string, message: string, details?: unknown): ApiError {
    return new ApiError(HttpStatus.CONFLICT, code, message, details);
  }
}
