import { describe, expect, it } from 'vitest';
import { ValidationError } from '../../src/shared/errors/index.js';
import { buildPage, decodeCursor, encodeCursor } from '../../src/shared/utils/pagination.js';

describe('shared/utils/pagination', () => {
  it('encodes and decodes a cursor with string sortValue and id', () => {
    const payload = {
      sortValue: '2026-12-15T17:00:00.000Z',
      id: '550e8400-e29b-41d4-a716-446655440000',
    };

    const encoded = encodeCursor(payload);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeCursor(encoded)).toEqual(payload);
  });

  it('encodes and decodes a cursor with numeric sortValue', () => {
    const payload = {
      sortValue: 450_000,
      id: '550e8400-e29b-41d4-a716-446655440001',
    };

    const encoded = encodeCursor(payload);
    expect(decodeCursor(encoded)).toEqual(payload);
  });

  it('throws ValidationError when decoding invalid cursors', () => {
    expect(() => decodeCursor('')).toThrow(ValidationError);
    expect(() => decodeCursor('not!valid@base64')).toThrow(ValidationError);
    expect(() => decodeCursor('bm90LWpzb24')).toThrow(ValidationError); // "not-json"

    const missingId = Buffer.from(JSON.stringify({ sortValue: '2026-01-01' })).toString(
      'base64url',
    );
    expect(() => decodeCursor(missingId)).toThrow(ValidationError);
  });

  it('builds a Page with nextCursor when limit + 1 rows are returned and null on last page', () => {
    const fetched = [
      { id: 'id-1', publishedAt: '2026-12-15T12:00:00.000Z' },
      { id: 'id-2', publishedAt: '2026-12-15T11:00:00.000Z' },
      { id: 'id-3', publishedAt: '2026-12-15T10:00:00.000Z' },
    ];

    // Page 1 (limit = 2, fetched 3 rows -> hasMore = true)
    const page1 = buildPage(fetched, 2, (row) => ({
      sortValue: row.publishedAt,
      id: row.id,
    }));
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    if (page1.nextCursor) {
      expect(decodeCursor(page1.nextCursor)).toEqual({
        sortValue: '2026-12-15T11:00:00.000Z',
        id: 'id-2',
      });
    }

    // Final page (limit = 2, fetched 1 row -> hasMore = false)
    const finalRow = fetched[2];
    if (!finalRow) {
      throw new Error('Expected third fixture row');
    }
    const page2 = buildPage([finalRow], 2, (row) => ({
      sortValue: row.publishedAt,
      id: row.id,
    }));
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();
  });
});
