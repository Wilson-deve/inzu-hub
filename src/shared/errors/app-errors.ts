import { ERROR_CODES, type ErrorCode } from './error-codes.js';

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly httpStatus: number;
  public readonly details?: unknown;
  public readonly isOperational = true;

  constructor(code: ErrorCode, httpStatus: number, message?: string, details?: unknown) {
    super(message);
    this.name = new.target.name;
    this.code = code;
    this.httpStatus = httpStatus;
    if (details !== undefined) {
      this.details = details;
    }
    Error.captureStackTrace(this, new.target);
  }
}

export class ValidationError extends AppError {
  constructor(message: string, details?: unknown, code: ErrorCode = ERROR_CODES.VALIDATION_ERROR) {
    super(code, 400, message, details);
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(
    message = 'Upstream service unavailable',
    code: ErrorCode = ERROR_CODES.PROVIDER_ERROR,
    details?: Record<string, unknown>,
  ) {
    super(code, 503, message, details);
    this.name = 'ServiceUnavailableError';
  }
}

export class UnauthorizedError extends AppError {
  constructor(
    message = 'Authentication required',
    code: ErrorCode = ERROR_CODES.UNAUTHENTICATED,
    details?: unknown,
  ) {
    super(code, 401, message, details);
  }
}

export class ForbiddenError extends AppError {
  constructor(message = 'Forbidden', code: ErrorCode = ERROR_CODES.FORBIDDEN, details?: unknown) {
    super(code, 403, message, details);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string, code: ErrorCode = ERROR_CODES.NOT_FOUND, details?: unknown) {
    super(code, 404, message, details);
  }
}

export class ConflictError extends AppError {
  constructor(message: string, code: ErrorCode = ERROR_CODES.CONFLICT, details?: unknown) {
    super(code, 409, message, details);
  }
}

export class GoneError extends AppError {
  constructor(message: string, code: ErrorCode = ERROR_CODES.HOLD_EXPIRED, details?: unknown) {
    super(code, 410, message, details);
  }
}

export class BadGatewayError extends AppError {
  constructor(
    message = 'Upstream provider returned an invalid response',
    code: ErrorCode = ERROR_CODES.PROVIDER_UNAVAILABLE,
    details?: unknown,
  ) {
    super(code, 502, message, details);
  }
}

export class UnprocessableError extends AppError {
  constructor(
    message: string,
    code: ErrorCode = ERROR_CODES.INVALID_TRANSITION,
    details?: unknown,
  ) {
    super(code, 422, message, details);
  }
}
