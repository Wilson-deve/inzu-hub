import { describe, it, expect } from 'vitest';

import { ERROR_CODES } from '../../src/shared/errors/error-codes.js';
import {
  ForbiddenError,
  AppError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
  ConflictError,
  GoneError,
  UnprocessableError,
} from '../../src/shared/errors/index.js';

describe('AppError', () => {
  it('creates an error with the correct properties', () => {
    //Arrange
    const code = ERROR_CODES.VALIDATION_ERROR;
    const httpStatus = 400;
    const message = 'Invalid request';

    //Act
    const error = new AppError(code, httpStatus, message);

    //Assert
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(AppError);

    expect(error.code).toBe(code);
    expect(error.httpStatus).toBe(httpStatus);
    expect(error.message).toBe(message);
    expect(error.name).toBe('AppError');
    expect(error.isOperational).toBe(true);
  });

  describe('AppError optional properties', () => {
    it('use an empty message when message is omitted', () => {
      // Arrange & Act
      const error = new AppError(ERROR_CODES.VALIDATION_ERROR, 400);

      // Assert
      expect(error.message).toBe('');
    });

    it('leaves details undefined when details are omitted', () => {
      // Arrange & Act
      const error = new AppError(ERROR_CODES.VALIDATION_ERROR, 400, 'Invalid request');

      // Assert
      expect(error.details).toBeUndefined();
    });

    it('preserves details when provided', () => {
      // Arrange
      const details = {
        field: 'email',
        reason: 'Invalid email format',
      };

      // Act
      const error = new AppError(ERROR_CODES.VALIDATION_ERROR, 400, 'Validation failed', details);

      // Assert
      expect(error.details).toEqual(details);
    });

    it('preserves null details', () => {
      const error = new AppError(ERROR_CODES.VALIDATION_ERROR, 400, 'Invalid request', null);

      expect(error.details).toBeNull();
    });
  });

  describe('AppError stack trace', () => {
    it('creates a stack trace', () => {
      const error = new AppError(ERROR_CODES.VALIDATION_ERROR, 400, 'Invalid request');

      expect(error.stack).toBeDefined();
      expect(error.stack).toContain('AppError');
    });

    it('uses the actual subclass name', () => {
      const error = new NotFoundError('Product not found');

      expect(error.name).toBe('NotFoundError');
    });
  });

  describe('ValidationError', () => {
    it('creates a validation error with default code and HTTP status', () => {
      const error = new ValidationError('Invalid email');

      expect(error).toBeInstanceOf(AppError);
      expect(error).toBeInstanceOf(Error);

      expect(error.name).toBe('ValidationError');
      expect(error.message).toBe('Invalid email');
      expect(error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(error.httpStatus).toBe(400);
      expect(error.isOperational).toBe(true);
    });

    it('preserves custom details', () => {
      const details = { field: 'email' };

      const error = new ValidationError('Invalid email', details);

      expect(error.details).toEqual(details);
    });

    it('accepts a custom error code', () => {
      const error = new ValidationError('Invalid email', undefined, ERROR_CODES.INVALID_TRANSITION);

      expect(error.code).toBe(ERROR_CODES.INVALID_TRANSITION);
    });
  });

  describe('UnauthorizedError', () => {
    it('uses the default message, code and HTTP status', () => {
      const error = new UnauthorizedError();

      expect(error.name).toBe('UnauthorizedError');
      expect(error.message).toBe('Authentication required');
      expect(error.code).toBe(ERROR_CODES.UNAUTHENTICATED);
      expect(error.httpStatus).toBe(401);
    });

    it('accepts a custom message', () => {
      const error = new UnauthorizedError('Invalid credentials');

      expect(error.message).toBe('Invalid credentials');
    });

    it('accepts custom details', () => {
      const details = { reason: 'Token expired' };

      const error = new UnauthorizedError('Session expired', ERROR_CODES.UNAUTHENTICATED, details);

      expect(error.details).toEqual(details);
    });
  });

  describe('ForbiddenError', () => {
    it('uses the default message, code and HTTP status', () => {
      const error = new ForbiddenError();

      expect(error.name).toBe('ForbiddenError');
      expect(error.message).toBe('Forbidden');
      expect(error.code).toBe(ERROR_CODES.FORBIDDEN);
      expect(error.httpStatus).toBe(403);
    });

    it('accepts a custom message and details', () => {
      const details = { requiredRole: 'admin' };

      const error = new ForbiddenError(
        'You do not have permission',
        ERROR_CODES.FORBIDDEN,
        details,
      );

      expect(error.message).toBe('You do not have permission');
      expect(error.details).toEqual(details);
    });
  });

  describe('NotFoundError', () => {
    it('uses the default code and HTTP status', () => {
      const error = new NotFoundError('Product not found');

      expect(error.name).toBe('NotFoundError');
      expect(error.message).toBe('Product not found');
      expect(error.code).toBe(ERROR_CODES.NOT_FOUND);
      expect(error.httpStatus).toBe(404);
    });

    it('accepts custom error codes', () => {
      const error = new NotFoundError('User not found', ERROR_CODES.NOT_FOUND);

      expect(error.code).toBe(ERROR_CODES.NOT_FOUND);
    });
  });

  describe('ConflictError', () => {
    it('uses the default code and HTTP status', () => {
      const error = new ConflictError('Email already exists');

      expect(error.name).toBe('ConflictError');
      expect(error.message).toBe('Email already exists');
      expect(error.code).toBe(ERROR_CODES.CONFLICT);
      expect(error.httpStatus).toBe(409);
    });
  });

  describe('GoneError', () => {
    it('uses the default code and HTTP status', () => {
      const error = new GoneError('Reservation has expired');

      expect(error.name).toBe('GoneError');
      expect(error.message).toBe('Reservation has expired');
      expect(error.code).toBe(ERROR_CODES.HOLD_EXPIRED);
      expect(error.httpStatus).toBe(410);
    });
  });

  describe('UnprocessableError', () => {
    it('uses the default code and HTTP status', () => {
      const error = new UnprocessableError('Invalid order transition');

      expect(error.name).toBe('UnprocessableError');
      expect(error.message).toBe('Invalid order transition');
      expect(error.code).toBe(ERROR_CODES.INVALID_TRANSITION);
      expect(error.httpStatus).toBe(422);
    });
  });
});
