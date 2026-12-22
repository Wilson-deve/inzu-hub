import { describe, it, expect } from 'vitest';
import { parseEnv } from '../../src/config/env.schema.js';

const validEnv: NodeJS.ProcessEnv = {
  NODE_ENV: 'test',
  PORT: '3000',
  LOG_LEVEL: 'info',
  CORS_ORIGINS: 'http://localhost:5173',
  DATABASE_URL: 'postgresql://user:password@localhost:5432/testdb',
  REDIS_URL: 'redis://localhost:6379',
  JWT_ACCESS_SECRET: 'a'.repeat(32),
  S3_ENDPOINT: 'http://localhost:9000',
  S3_BUCKET: 'test-bucket',
  S3_PUBLIC_BUCKET: 'test-public-bucket',
  S3_PUBLIC_BASE_URL: 'https://cdn.example.com',
  S3_ACCESS_KEY: 'test-access-key',
  S3_SECRET_KEY: 's'.repeat(32),
};

describe('parseEnv', () => {
  it('throws when DATABASE_URL is missing', () => {
    // Arrange
    const config = { ...validEnv };
    delete config.DATABASE_URL;

    // Act & Assert
    expect(() => parseEnv(config)).toThrow(/DATABASE_URL/);
  });

  describe('required environment variables', () => {
    it.each(['DATABASE_URL', 'REDIS_URL', 'JWT_ACCESS_SECRET'])(
      'throws when %s is missing',
      (key) => {
        const config = { ...validEnv, [key]: undefined };
        // delete config[key];

        expect(() => parseEnv(config)).toThrow(new RegExp(key));
      },
    );
  });

  describe('default values', () => {
    it('uses default values when optional variables are missing', () => {
      const config: NodeJS.ProcessEnv = {
        DATABASE_URL: validEnv.DATABASE_URL,
        REDIS_URL: validEnv.REDIS_URL,
        JWT_ACCESS_SECRET: validEnv.JWT_ACCESS_SECRET,
        S3_ENDPOINT: validEnv.S3_ENDPOINT,
        S3_BUCKET: validEnv.S3_BUCKET,
        S3_PUBLIC_BUCKET: validEnv.S3_PUBLIC_BUCKET,
        S3_PUBLIC_BASE_URL: validEnv.S3_PUBLIC_BASE_URL,
        S3_ACCESS_KEY: validEnv.S3_ACCESS_KEY,
        S3_SECRET_KEY: validEnv.S3_SECRET_KEY,
      };

      const result = parseEnv(config);

      expect(result.NODE_ENV).toBe('development');
      expect(result.PORT).toBe(3000);
      expect(result.LOG_LEVEL).toBe('info');
      expect(result.ACCESS_TOKEN_TTL_SECONDS).toBe(900);
      expect(result.REFRESH_TOKEN_TTL_DAYS).toBe(30);
      expect(result.HOLD_TTL_SECONDS).toBe(600);
    });
  });

  describe('Type coercion', () => {
    it('convert PORT from string to number', () => {
      const config: NodeJS.ProcessEnv = {
        ...validEnv,
        PORT: '4000',
      };

      const result = parseEnv(config);

      expect(result.PORT).toBe(4000);
      expect(typeof result.PORT).toBe('number');
    });
  });

  describe('CORS_ORIGINS transformation', () => {
    it('splits origins, trims whitespace and removes empty entries', () => {
      const result = parseEnv({
        ...validEnv,
        CORS_ORIGINS: 'http://localhost:5173, https://example.com, ,',
      });

      expect(result.CORS_ORIGINS).toEqual(['http://localhost:5173', 'https://example.com']);
    });
  });

  describe('validation rules', () => {
    it.each([
      ['PORT', '0'],
      ['PORT', '-3000'],
      ['PORT', '3.5'],
      ['ACCESS_TOKEN_TTL_SECONDS', '0'],
      ['REFRESH_TOKEN_TTL_DAYS', '-1'],
      ['HOLD_TTL_SECONDS', '2.5'],
    ])('rejects invalid %s value: %s', (key, value) => {
      expect(() =>
        parseEnv({
          ...validEnv,
          [key]: value,
        }),
      ).toThrow();
    });

    it('reject invalid NODE_ENV', () => {
      expect(() =>
        parseEnv({
          ...validEnv,
          NODE_ENV: 'staging',
        }),
      ).toThrow(/NODE_ENV/);
    });
  });
});
