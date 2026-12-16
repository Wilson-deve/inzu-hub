import { ValidationError } from '../errors/index.js';

export interface CursorPayload {
  sortValue: string | number;
  id: string;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | null;
}

export function encodeCursor(obj: CursorPayload): string {
  const json = JSON.stringify({ sortValue: obj.sortValue, id: obj.id });
  return Buffer.from(json, 'utf-8').toString('base64url').replace(/=+$/, '');
}

export function decodeCursor(cursor: string): CursorPayload {
  if (typeof cursor !== 'string' || cursor.trim().length === 0) {
    throw new ValidationError('Pagination cursor cannot be empty');
  }

  // Strict base64url character check so garbage strings don't silently decode partial bytes
  if (!/^[A-Za-z0-9_-]+={0,2}$/.test(cursor)) {
    throw new ValidationError('Invalid pagination cursor format');
  }

  let parsed: unknown;
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf-8');
    parsed = JSON.parse(decoded) as unknown;
  } catch {
    throw new ValidationError('Invalid pagination cursor encoding');
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError('Invalid pagination cursor payload');
  }

  const record = parsed as Record<string, unknown>;
  const { sortValue, id } = record;

  const isValidSortValue =
    (typeof sortValue === 'string' && sortValue.length > 0) ||
    (typeof sortValue === 'number' && Number.isFinite(sortValue));

  if (!isValidSortValue || typeof id !== 'string' || id.length === 0) {
    throw new ValidationError('Pagination cursor is missing valid sortValue or id');
  }

  return { sortValue, id };
}

export function buildPage<T>(
  rows: T[],
  limit: number,
  getCursorPayload: (lastItem: T) => CursorPayload,
): Page<T> {
  const hasMore = rows.length > limit;
  const items = hasMore ? rows.slice(0, limit) : rows;
  const lastItem = items[items.length - 1];

  return {
    items,
    nextCursor: hasMore && lastItem !== undefined ? encodeCursor(getCursorPayload(lastItem)) : null,
  };
}
