import { eq } from 'drizzle-orm';
import { db, type DbOrTx } from '../../../db/index.js';
import { users, type NewUser, type User } from '../../../db/schema/identity.js';
import { ConflictError, ERROR_CODES } from '../../../shared/errors/index.js';

export type UserStatus = User['status'];

export type UpdateUserInput = Partial<
  Pick<
    NewUser,
    | 'email'
    | 'phone'
    | 'passwordHash'
    | 'fullName'
    | 'systemRole'
    | 'status'
    | 'emailVerifiedAt'
    | 'phoneVerifiedAt'
    | 'lastLoginAt'
  >
>;

function mapUserUniqueViolation(err: unknown): never {
  const pgErr =
    typeof err === 'object' &&
    err !== null &&
    'cause' in err &&
    typeof err.cause === 'object' &&
    err.cause !== null
      ? (err.cause as { code?: unknown; constraint?: unknown; detail?: unknown })
      : (err as { code?: unknown; constraint?: unknown; detail?: unknown } | null);

  if (pgErr?.code === '23505') {
    const constraint = typeof pgErr.constraint === 'string' ? pgErr.constraint : '';
    const detail = typeof pgErr.detail === 'string' ? pgErr.detail : '';

    if (constraint.includes('phone') || detail.includes('(phone)')) {
      throw new ConflictError('Phone number is already registered', ERROR_CODES.PHONE_TAKEN);
    }
    throw new ConflictError('Email address is already registered', ERROR_CODES.EMAIL_TAKEN);
  }

  throw err;
}

export class UserRepository {
  /**
   * Normalizes email to lowercase and inserts a new user.
   * Maps PostgreSQL unique constraint violations to EMAIL_TAKEN or PHONE_TAKEN (409).
   */
  public async create(data: NewUser, executor: DbOrTx = db): Promise<User> {
    try {
      const [created] = await executor
        .insert(users)
        .values({
          ...data,
          email: data.email.trim().toLowerCase(),
          ...(data.phone !== undefined && data.phone !== null ? { phone: data.phone.trim() } : {}),
        })
        .returning();

      if (!created) {
        throw new Error('Failed to insert user record');
      }

      return { ...created };
    } catch (err: unknown) {
      mapUserUniqueViolation(err);
    }
  }

  /**
   * Looks up a user by lowercased email address.
   */
  public async findByEmail(email: string, executor: DbOrTx = db): Promise<User | null> {
    const [found] = await executor
      .select()
      .from(users)
      .where(eq(users.email, email.trim().toLowerCase()))
      .limit(1);

    return found ? { ...found } : null;
  }

  /**
   * Looks up a user by primary UUID.
   */
  public async findById(id: string, executor: DbOrTx = db): Promise<User | null> {
    const [found] = await executor.select().from(users).where(eq(users.id, id)).limit(1);

    return found ? { ...found } : null;
  }

  /**
   * Updates mutable user fields (normalizing email if present and mapping unique violations).
   */
  public async update(
    id: string,
    patch: UpdateUserInput,
    executor: DbOrTx = db,
  ): Promise<User | null> {
    try {
      const [updated] = await executor
        .update(users)
        .set({
          ...patch,
          ...(patch.email !== undefined ? { email: patch.email.trim().toLowerCase() } : {}),
          ...(patch.phone !== undefined && patch.phone !== null
            ? { phone: patch.phone.trim() }
            : {}),
          updatedAt: new Date(),
        })
        .where(eq(users.id, id))
        .returning();

      return updated ? { ...updated } : null;
    } catch (err: unknown) {
      mapUserUniqueViolation(err);
    }
  }

  /**
   * Updates a user's account status ('active' | 'suspended' | 'deleted').
   */
  public async setStatus(
    id: string,
    status: UserStatus,
    executor: DbOrTx = db,
  ): Promise<User | null> {
    const [updated] = await executor
      .update(users)
      .set({
        status,
        updatedAt: new Date(),
      })
      .where(eq(users.id, id))
      .returning();

    return updated ? { ...updated } : null;
  }
}

export const userRepository = new UserRepository();
