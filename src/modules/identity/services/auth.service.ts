import { randomBytes, randomUUID } from 'node:crypto';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { env } from '../../../config/env.js';
import { db, type DbOrTx } from '../../../db/index.js';
import { tenantMembers, tenants } from '../../../db/schema/agencies.js';
import { passwordResetTokens, type User } from '../../../db/schema/identity.js';
import { notifications } from '../../../db/schema/notifications.js';
import { notificationsQueue } from '../../../shared/queue/queues.js';
import {
  ERROR_CODES,
  ForbiddenError,
  NotFoundError,
  UnauthorizedError,
  ValidationError,
} from '../../../shared/errors/index.js';
import type {
  AuthTokensResponse,
  LoginRequest,
  MeResponse,
  RegisterRequest,
  UpdateProfileRequest,
  UserProfileResponse,
} from '../dtos/auth.dto.js';
import { RefreshTokenRepository } from '../repositories/refresh-token.repository.js';
import { UserRepository, type UpdateUserInput } from '../repositories/user.repository.js';
import { auditService } from './audit.service.js';
import { PasswordService } from './password.service.js';
import { TokenService } from './token.service.js';

export interface SessionMetadata {
  userAgent?: string;
  ip?: string;
}

const E164_RWANDA_PHONE_REGEX = /^\+2507[2389]\d{7}$/;
const THIRTY_MINUTES_MS = 30 * 60 * 1000;

export type SendPasswordResetFn = (params: {
  userId: string;
  email: string;
  rawToken: string;
  expiresAt: Date;
}) => Promise<void>;

const defaultSendPasswordReset: SendPasswordResetFn = async ({ userId, rawToken, expiresAt }) => {
  const dedupeKey = `password-reset:${userId}:${String(expiresAt.getTime())}`;
  const [inserted] = await db
    .insert(notifications)
    .values({
      userId,
      channel: 'email',
      template: 'password-reset',
      payload: {
        resetToken: rawToken,
        expiresAt: expiresAt.toISOString(),
      },
      status: 'queued',
      dedupeKey,
    })
    .onConflictDoNothing({ target: notifications.dedupeKey })
    .returning({ id: notifications.id });

  if (inserted) {
    await notificationsQueue.add(
      'deliver-notification',
      { notificationId: inserted.id, dedupeKey },
      { jobId: `notif-${inserted.id}` },
    );
  }
};

// Pre-computed dummy Argon2id hash so unknown-email logins still run constant-time verification
const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=19456,t=2,p=1$c29tZXNhbHRmb3J0aW1pbmc$8v+1234567890abcdefghijklmnopqrstuvwxyzABCD';

export function toUserProfile(user: User): UserProfileResponse {
  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    fullName: user.fullName,
    systemRole: user.systemRole,
    status: user.status,
    emailVerifiedAt: user.emailVerifiedAt ? user.emailVerifiedAt.toISOString() : null,
    phoneVerifiedAt: user.phoneVerifiedAt ? user.phoneVerifiedAt.toISOString() : null,
    lastLoginAt: user.lastLoginAt ? user.lastLoginAt.toISOString() : null,
    createdAt: user.createdAt.toISOString(),
  };
}

function validateOptionalPhone(phone?: string | null): void {
  if (phone !== undefined && phone !== null && !E164_RWANDA_PHONE_REGEX.test(phone.trim())) {
    throw new ValidationError(
      'Phone number must be a valid Rwandan E.164 number (+2507XXXXXXXX)',
      undefined,
      ERROR_CODES.INVALID_PHONE,
    );
  }
}

export class AuthService {
  constructor(
    private readonly userRepo: UserRepository = new UserRepository(),
    private readonly refreshTokenRepo: RefreshTokenRepository = new RefreshTokenRepository(),
    private readonly passwordSvc: PasswordService = new PasswordService(),
    private readonly tokenSvc: TokenService = new TokenService(),
    private readonly sendPasswordReset: SendPasswordResetFn = defaultSendPasswordReset,
  ) {}

  private async issueSessionTokens(
    user: User,
    familyId: string,
    meta: SessionMetadata,
    executor: DbOrTx = db,
  ): Promise<AuthTokensResponse> {
    const accessToken = await this.tokenSvc.signAccessToken({
      id: user.id,
      systemRole: user.systemRole,
    });
    const refresh = this.tokenSvc.generateRefreshToken();

    await this.refreshTokenRepo.create(
      {
        userId: user.id,
        tokenHash: refresh.tokenHash,
        familyId,
        expiresAt: refresh.expiresAt,
        ...(meta.userAgent !== undefined ? { userAgent: meta.userAgent } : {}),
        ...(meta.ip !== undefined ? { ip: meta.ip } : {}),
      },
      executor,
    );

    return {
      accessToken,
      refreshToken: refresh.rawToken,
      expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
      user: toUserProfile(user),
    };
  }

  /**
   * IDN-01: Creates a user account with Argon2id password hash and issues initial tokens.
   */
  public async register(
    input: RegisterRequest,
    meta: SessionMetadata = {},
  ): Promise<AuthTokensResponse> {
    const normalizedEmail = input.email.trim().toLowerCase();
    if (!normalizedEmail.includes('@')) {
      throw new ValidationError('A valid email address is required');
    }

    const trimmedName = input.fullName.trim();
    if (trimmedName.length < 2) {
      throw new ValidationError('Full name must be at least 2 characters long');
    }

    validateOptionalPhone(input.phone);

    const passwordHash = await this.passwordSvc.hash(input.password);

    const createdUser = await this.userRepo.create({
      email: normalizedEmail,
      ...(input.phone !== undefined ? { phone: input.phone.trim() } : {}),
      passwordHash,
      fullName: trimmedName,
      systemRole: 'user',
      status: 'active',
    });

    return this.issueSessionTokens(createdUser, randomUUID(), meta);
  }

  /**
   * IDN-02: Authenticates email + password.
   * Returns identical INVALID_CREDENTIALS for unknown email and wrong password.
   * Rejects suspended/deleted accounts with ACCOUNT_SUSPENDED.
   * Records audit logs for both failed and successful login attempts.
   */
  public async login(input: LoginRequest, meta: SessionMetadata = {}): Promise<AuthTokensResponse> {
    const user = await this.userRepo.findByEmail(input.email);

    if (!user) {
      // Run password verification for constant-time behavior
      await this.passwordSvc.verify(DUMMY_ARGON2_HASH, input.password);

      // Record failed login attempt for unknown email (use random UUID as entity ID)
      const unknownUserId = randomUUID();
      await auditService.record({
        action: 'auth.login_failed',
        entityType: 'user',
        entityId: unknownUserId,
        metadata: { email: input.email, reason: 'unknown_email' },
        actorId: null, // No actor for failed attempts
        ip: meta.ip ?? null,
      });

      throw new UnauthorizedError('Invalid email or password', ERROR_CODES.INVALID_CREDENTIALS);
    }

    const passwordMatches = await this.passwordSvc.verify(user.passwordHash, input.password);
    if (!passwordMatches) {
      // Record failed login attempt for wrong password
      await auditService.record({
        action: 'auth.login_failed',
        entityType: 'user',
        entityId: user.id,
        metadata: { email: input.email, reason: 'wrong_password' },
        actorId: null, // No actor for failed attempts
        ip: meta.ip ?? null,
      });

      throw new UnauthorizedError('Invalid email or password', ERROR_CODES.INVALID_CREDENTIALS);
    }

    if (user.status !== 'active') {
      // Record failed login attempt for suspended account
      await auditService.record({
        action: 'auth.login_failed',
        entityType: 'user',
        entityId: user.id,
        metadata: { email: input.email, reason: 'account_suspended', status: user.status },
        actorId: user.id, // We know the user, but they're suspended
        ip: meta.ip ?? null,
      });

      throw new ForbiddenError('Account has been suspended', ERROR_CODES.ACCOUNT_SUSPENDED);
    }

    const updatedUser = (await this.userRepo.update(user.id, { lastLoginAt: new Date() })) ?? user;

    // Record successful login
    await auditService.record({
      action: 'auth.login',
      entityType: 'user',
      entityId: user.id,
      metadata: { email: input.email },
      actorId: user.id, // The user who logged in
      ip: meta.ip ?? null,
    });

    return this.issueSessionTokens(updatedUser, randomUUID(), meta);
  }

  /**
   * IDN-02: Rotates a refresh token in the same family.
   * If an already-replaced or revoked token is presented, revokes the entire family (TOKEN_REUSED).
   */
  public async refresh(
    rawRefreshToken: string,
    meta: SessionMetadata = {},
  ): Promise<AuthTokensResponse> {
    if (!rawRefreshToken || rawRefreshToken.trim().length === 0) {
      throw new UnauthorizedError('Invalid refresh token', ERROR_CODES.INVALID_TOKEN);
    }

    const tokenHash = this.tokenSvc.hashToken(rawRefreshToken.trim());
    const existing = await this.refreshTokenRepo.findByHash(tokenHash);

    if (!existing) {
      throw new UnauthorizedError('Invalid refresh token', ERROR_CODES.INVALID_TOKEN);
    }

    // Reuse detection: if token was already replaced or revoked, revoke the entire token family!
    if (existing.replacedBy !== null || existing.revokedAt !== null) {
      await this.refreshTokenRepo.revokeFamily(existing.familyId);
      throw new UnauthorizedError(
        'Refresh token reuse detected; session family revoked',
        ERROR_CODES.TOKEN_REUSED,
      );
    }

    if (existing.expiresAt <= new Date()) {
      await this.refreshTokenRepo.revokeFamily(existing.familyId);
      throw new UnauthorizedError('Refresh token has expired', ERROR_CODES.INVALID_TOKEN);
    }

    const user = await this.userRepo.findById(existing.userId);
    if (!user) {
      throw new UnauthorizedError('User not found', ERROR_CODES.INVALID_TOKEN);
    }

    if (user.status !== 'active') {
      await this.refreshTokenRepo.revokeAllForUser(user.id);
      throw new ForbiddenError('Account has been suspended', ERROR_CODES.ACCOUNT_SUSPENDED);
    }

    const nextRefresh = this.tokenSvc.generateRefreshToken();
    const rotated = await this.refreshTokenRepo.rotate(existing.id, {
      userId: user.id,
      tokenHash: nextRefresh.tokenHash,
      familyId: existing.familyId,
      expiresAt: nextRefresh.expiresAt,
      ...(meta.userAgent !== undefined ? { userAgent: meta.userAgent } : {}),
      ...(meta.ip !== undefined ? { ip: meta.ip } : {}),
    });

    // If a concurrent request rotated `existing.id` milliseconds earlier, treat as reuse
    if (!rotated) {
      await this.refreshTokenRepo.revokeFamily(existing.familyId);
      throw new UnauthorizedError(
        'Refresh token reuse detected; session family revoked',
        ERROR_CODES.TOKEN_REUSED,
      );
    }

    const accessToken = await this.tokenSvc.signAccessToken({
      id: user.id,
      systemRole: user.systemRole,
    });

    return {
      accessToken,
      refreshToken: nextRefresh.rawToken,
      expiresIn: env.ACCESS_TOKEN_TTL_SECONDS,
      user: toUserProfile(user),
    };
  }

  /**
   * IDN-02: Revokes the active session family for the presented refresh token.
   */
  public async logout(rawRefreshToken: string): Promise<void> {
    if (!rawRefreshToken || rawRefreshToken.trim().length === 0) {
      return;
    }
    const tokenHash = this.tokenSvc.hashToken(rawRefreshToken.trim());
    const existing = await this.refreshTokenRepo.findByHash(tokenHash);
    if (existing) {
      await this.refreshTokenRepo.revokeFamily(existing.familyId);
    }
  }

  /**
   * IDN-03: Returns the authenticated user's profile.
   */
  public async getProfile(userId: string): Promise<UserProfileResponse> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new NotFoundError('User not found', ERROR_CODES.NOT_FOUND);
    }
    return toUserProfile(user);
  }

  /**
   * IDN-03: Updates fullName or phone; clears phoneVerifiedAt when phone changes.
   */
  public async updateProfile(
    userId: string,
    input: UpdateProfileRequest,
  ): Promise<UserProfileResponse> {
    const existing = await this.userRepo.findById(userId);
    if (!existing) {
      throw new NotFoundError('User not found', ERROR_CODES.NOT_FOUND);
    }

    validateOptionalPhone(input.phone);

    const patch: UpdateUserInput = {};

    if (input.fullName !== undefined) {
      const trimmed = input.fullName.trim();
      if (trimmed.length < 2) {
        throw new ValidationError('Full name must be at least 2 characters long');
      }
      patch.fullName = trimmed;
    }
    if (input.phone !== undefined) {
      const normalizedPhone = input.phone === null ? null : input.phone.trim();
      if (normalizedPhone !== existing.phone) {
        patch.phone = normalizedPhone;
        patch.phoneVerifiedAt = null;
      }
    }
    const updated = await this.userRepo.update(userId, patch);
    if (!updated) {
      throw new NotFoundError('User not found', ERROR_CODES.NOT_FOUND);
    }
    return toUserProfile(updated);
  }

  public async getMe(userId: string): Promise<MeResponse> {
    const user = await this.userRepo.findById(userId);
    if (!user) {
      throw new NotFoundError('User not found', ERROR_CODES.NOT_FOUND);
    }

    const [activeMembership] = await db
      .select({
        tenantId: tenants.id,
        tenantName: tenants.name,
        role: tenantMembers.role,
      })
      .from(tenantMembers)
      .innerJoin(tenants, eq(tenantMembers.tenantId, tenants.id))
      .where(and(eq(tenantMembers.userId, userId), eq(tenantMembers.status, 'active')))
      .limit(1);

    return {
      user: toUserProfile(user),
      membership: activeMembership ?? null,
    };
  }

  /**
   * IDN-05: Generates a 32-byte single-use reset token (stored as SHA-256 hash, valid 30 min).
   * Always returns an identical response even when the email is not registered.
   */
  public async forgotPassword(email: string): Promise<{ message: string }> {
    const genericResponse = {
      message: 'If an account exists with that email, a password reset link has been sent.',
    };

    const user = await this.userRepo.findByEmail(email);
    if (!user || user.status !== 'active') {
      return genericResponse;
    }

    const rawToken = randomBytes(32).toString('base64url').replace(/=+$/, '');
    const tokenHash = this.tokenSvc.hashToken(rawToken);
    const expiresAt = new Date(Date.now() + THIRTY_MINUTES_MS);

    await db.insert(passwordResetTokens).values({
      userId: user.id,
      tokenHash,
      expiresAt,
    });

    await this.sendPasswordReset({
      userId: user.id,
      email: user.email,
      rawToken,
      expiresAt,
    });

    return genericResponse;
  }

  /**
   * IDN-05: Validates the single-use reset token, updates the user's Argon2id password hash,
   * marks the token used, and revokes all active refresh tokens for the user.
   */
  public async resetPassword(rawToken: string, newPassword: string): Promise<void> {
    if (!rawToken || rawToken.trim().length === 0) {
      throw new UnauthorizedError('Invalid or expired reset token', ERROR_CODES.INVALID_TOKEN);
    }

    // Validate password length & common-password blocklist before touching the token
    const newPasswordHash = await this.passwordSvc.hash(newPassword);
    const tokenHash = this.tokenSvc.hashToken(rawToken.trim());
    const now = new Date();

    await db.transaction(async (tx) => {
      const [record] = await tx
        .select()
        .from(passwordResetTokens)
        .where(eq(passwordResetTokens.tokenHash, tokenHash))
        .limit(1);

      if (!record || record.usedAt !== null || record.expiresAt <= now) {
        throw new UnauthorizedError(
          'Invalid or expired password reset token',
          ERROR_CODES.INVALID_TOKEN,
        );
      }

      // Atomically claim the single-use token so concurrent replays cannot succeed
      const [claimed] = await tx
        .update(passwordResetTokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(passwordResetTokens.id, record.id),
            isNull(passwordResetTokens.usedAt),
            gt(passwordResetTokens.expiresAt, now),
          ),
        )
        .returning({ id: passwordResetTokens.id });

      if (!claimed) {
        throw new UnauthorizedError(
          'Password reset token has already been used',
          ERROR_CODES.INVALID_TOKEN,
        );
      }

      await this.userRepo.update(record.userId, { passwordHash: newPasswordHash }, tx);

      // Revoke all active refresh token sessions across all devices
      await this.refreshTokenRepo.revokeAllForUser(record.userId, tx);
    });
  }
}
export const authService = new AuthService();
