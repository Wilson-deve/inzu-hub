import * as argon2 from 'argon2';
import type { HashOptions } from 'argon2';
import { ValidationError } from '../../../shared/errors/index.js';

const MIN_PASSWORD_LENGTH = 10;

// Common breached passwords (10+ chars and common patterns normalized)
const COMMON_PASSWORDS = new Set<string>([
  '1234567890',
  '12345678901',
  '123456789012',
  'password123',
  'password1234',
  'qwerty12345',
  'qwertyuiop',
  'iloveyou123',
  'admin12345',
  'welcome123',
  'letmein123',
  'football12',
  'baseball12',
  'dragon1234',
  'master1234',
  'monkey1234',
  'shadow1234',
  'sunshine12',
  'princess12',
  'trustno123',
  'passw0rd123',
  'p@ssw0rd123',
  'changeme123',
  'abc1234567',
  '1111111111',
  '0000000000',
  'kigali2024',
  'kigali2025',
  'kigali2026',
  'rwanda2024',
  'rwanda2025',
  'rwanda2026',
  'inzuhub123',
  'inzuhub2026',
]);

const ARGON2_OPTIONS: HashOptions = {
  type: argon2.argon2id,
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
};

export class PasswordService {
  /**
   * Validates password length (>= 10) and common-password blocklist, then hashes with Argon2id.
   */
  public async hash(password: string): Promise<string> {
    if (typeof password !== 'string' || password.length < MIN_PASSWORD_LENGTH) {
      throw new ValidationError(
        `Password must be at least ${String(MIN_PASSWORD_LENGTH)} characters long`,
      );
    }

    if (COMMON_PASSWORDS.has(password.trim().toLowerCase())) {
      throw new ValidationError('Password is too common; please choose a stronger password');
    }

    return argon2.hash(password, ARGON2_OPTIONS);
  }

  /**
   * Verifies a plaintext password against an Argon2id hash in constant time.
   */
  public async verify(hash: string, password: string): Promise<boolean> {
    if (!hash || !password) {
      return false;
    }
    try {
      return await argon2.verify(hash, password);
    } catch {
      return false;
    }
  }
}

export const passwordService = new PasswordService();
