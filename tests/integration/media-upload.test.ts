import { randomUUID } from 'node:crypto';
import { DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import { eq } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { env } from '../../src/config/env.js';
import { db } from '../../src/db/index.js';
import { tenantMembers, tenants } from '../../src/db/schema/agencies.js';
import { users } from '../../src/db/schema/identity.js';
import { listings } from '../../src/db/schema/listings.js';
import { listingMedia } from '../../src/db/schema/media.js';
import { tokenService } from '../../src/modules/identity/services/token.service.js';
import { mediaQueue } from '../../src/shared/queue/queues.js';
import { headObject, MAX_MEDIA_BYTES, s3Client } from '../../src/shared/storage/s3.js';
import { createTestApp } from '../setup.js';

const hasRealR2Endpoint =
  !env.S3_ENDPOINT.includes('localhost') && !env.S3_ENDPOINT.includes('127.0.0.1');

function mockS3Send(impl: (command: unknown) => Promise<unknown>): void {
  const spy = vi.spyOn(s3Client, 'send') as unknown as {
    mockImplementation: (fn: (command: unknown) => Promise<unknown>) => void;
  };
  spy.mockImplementation(impl);
}

describe('Media Upload & Deletion Integration (LST-03)', () => {
  const suffix = randomUUID().slice(0, 8);

  let tenantAId = '';
  let agentAId = '';
  let listingAId = '';
  let agentAToken = '';

  let tenantBId = '';
  let agentBId = '';
  let agentBToken = '';

  beforeAll(async () => {
    const insertedUsers = await db
      .insert(users)
      .values([
        {
          email: `media-agent-a-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Media Agent A',
        },
        {
          email: `media-agent-b-${suffix}@inzuhub.rw`,
          passwordHash: 'hashed_secret',
          fullName: 'Media Agent B',
        },
      ])
      .returning({ id: users.id });

    const [uA, uB] = insertedUsers;
    if (!uA || !uB) {
      throw new Error('Failed to seed media test users');
    }
    agentAId = uA.id;
    agentBId = uB.id;

    const insertedTenants = await db
      .insert(tenants)
      .values([
        {
          type: 'agency',
          name: `Media Agency A ${suffix}`,
          slug: `media-agency-a-${suffix}`,
          defaultDepositRwf: 10_000,
        },
        {
          type: 'agency',
          name: `Media Agency B ${suffix}`,
          slug: `media-agency-b-${suffix}`,
          defaultDepositRwf: 10_000,
        },
      ])
      .returning({ id: tenants.id });

    const [tA, tB] = insertedTenants;
    if (!tA || !tB) {
      throw new Error('Failed to seed media test tenants');
    }
    tenantAId = tA.id;
    tenantBId = tB.id;

    await db.insert(tenantMembers).values([
      { tenantId: tenantAId, userId: agentAId, role: 'agent', status: 'active' },
      { tenantId: tenantBId, userId: agentBId, role: 'agent', status: 'active' },
    ]);

    const [listing] = await db
      .insert(listings)
      .values({
        tenantId: tenantAId,
        createdBy: agentAId,
        title: `Media Test Listing ${suffix}`,
        description: 'A spacious Kigali apartment for media upload testing',
        listingType: 'rent',
        propertyType: 'apartment',
        priceRwf: 450_000,
        bedrooms: 2,
        bathrooms: 1,
        district: 'Gasabo',
        sector: 'Kacyiru',
        addressText: 'KG 543 St',
        location: { lng: 30.0619, lat: -1.9441 },
        amenities: ['water', 'wifi'],
        status: 'draft',
        fingerprint: `fp-media-${suffix}`,
      })
      .returning({ id: listings.id });

    if (!listing) {
      throw new Error('Failed to seed media test listing');
    }
    listingAId = listing.id;

    agentAToken = await tokenService.signAccessToken({
      id: agentAId,
      systemRole: 'user',
    });
    agentBToken = await tokenService.signAccessToken({
      id: agentBId,
      systemRole: 'user',
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await db.delete(listingMedia).where(eq(listingMedia.listingId, listingAId));
  });

  afterAll(async () => {
    await mediaQueue.obliterate({ force: true });
    if (listingAId) {
      await db.delete(listings).where(eq(listings.id, listingAId));
    }
    if (tenantAId) await db.delete(tenants).where(eq(tenants.id, tenantAId));
    if (tenantBId) await db.delete(tenants).where(eq(tenants.id, tenantBId));
    for (const userId of [agentAId, agentBId]) {
      if (userId) {
        await db.delete(users).where(eq(users.id, userId));
      }
    }
  });

  it('presigns (201), rejects invalid MIME types (400), and enforces the 15 photos per listing cap (400 VALIDATION_ERROR on #16)', async () => {
    const app = await createTestApp();

    // Invalid MIME type -> 400
    const badMimeRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/presign`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ contentType: 'application/pdf', sizeBytes: 1024 });

    expect(badMimeRes.status).toBe(400);

    // Presign 15 valid photos -> 201
    for (let i = 0; i < 15; i += 1) {
      const res = await request(app)
        .post(`/v1/listings/${listingAId}/media/presign`)
        .set('Authorization', `Bearer ${agentAToken}`)
        .send({ contentType: 'image/jpeg', sizeBytes: 2048 });

      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({
        mediaId: expect.any(String) as string,
        uploadUrl: expect.any(String) as string,
        storageKey: expect.stringContaining(`listings/${listingAId}/`) as string,
        expiresIn: 600,
        requiredHeaders: {
          'Content-Type': 'image/jpeg',
        },
      });
    }

    // Photo #16 -> 400 VALIDATION_ERROR
    const capRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/presign`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ contentType: 'image/png', sizeBytes: 2048 });

    expect(capRes.status).toBe(400);
    expect(capRes.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
      },
    });
  });

  it('POST /v1/listings/{id}/media/complete returns 400 when object was not uploaded', async () => {
    const app = await createTestApp();

    const presignRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/presign`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ contentType: 'image/webp', sizeBytes: 1024 });
    expect(presignRes.status).toBe(201);
    const { mediaId } = presignRes.body as { mediaId: string };

    mockS3Send((command) => {
      if (command instanceof HeadObjectCommand) {
        const err = new Error('NotFound');
        err.name = 'NotFound';
        return Promise.reject(err);
      }
      return Promise.resolve({});
    });

    const completeRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/complete`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ mediaId });

    expect(completeRes.status).toBe(400);
    expect(completeRes.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
      },
    });
  });

  it('POST /v1/listings/{id}/media/complete deletes object and returns 400 if contentLength > 8 MB', async () => {
    const app = await createTestApp();

    const presignRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/presign`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ contentType: 'image/jpeg', sizeBytes: 1024 });
    expect(presignRes.status).toBe(201);
    const { mediaId, storageKey } = presignRes.body as {
      mediaId: string;
      storageKey: string;
    };

    const deletedKeys: string[] = [];
    mockS3Send((command) => {
      if (command instanceof HeadObjectCommand) {
        return Promise.resolve({
          ContentLength: MAX_MEDIA_BYTES + 1,
          ContentType: 'image/jpeg',
          ETag: '"oversized-etag"',
        });
      }
      if (command instanceof DeleteObjectCommand) {
        if (command.input.Key) {
          deletedKeys.push(command.input.Key);
        }
        return Promise.resolve({});
      }
      return Promise.resolve({});
    });

    const completeRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/complete`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ mediaId });

    expect(completeRes.status).toBe(400);
    expect(completeRes.body).toMatchObject({
      error: {
        code: 'VALIDATION_ERROR',
      },
    });
    expect(deletedKeys).toContain(storageKey);

    const remainingRows = await db
      .select({ id: listingMedia.id })
      .from(listingMedia)
      .where(eq(listingMedia.id, mediaId));
    expect(remainingRows).toHaveLength(0);
  });

  it('POST /v1/listings/{id}/media/complete transitions to status="processing" and enqueues "image-process" on mediaQueue', async () => {
    const app = await createTestApp();

    const presignRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/presign`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ contentType: 'image/png', sizeBytes: 4096 });
    expect(presignRes.status).toBe(201);
    const { mediaId, storageKey } = presignRes.body as {
      mediaId: string;
      storageKey: string;
    };

    mockS3Send((command) => {
      if (command instanceof HeadObjectCommand) {
        return Promise.resolve({
          ContentLength: 4096,
          ContentType: 'image/png',
          ETag: '"valid-etag"',
        });
      }
      return Promise.resolve({});
    });

    const queueAddSpy = vi.spyOn(mediaQueue, 'add');

    const completeRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/complete`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ mediaId, position: 0 });

    expect(completeRes.status).toBe(200);
    expect(completeRes.body).toMatchObject({
      id: mediaId,
      listingId: listingAId,
      storageKey,
      status: 'processing',
      position: 0,
    });

    expect(queueAddSpy).toHaveBeenCalledWith('image-process', {
      mediaId,
      listingId: listingAId,
      storageKey,
    });
  });

  it.runIf(hasRealR2Endpoint)(
    'uploads a real object to R2 via presigned URL, completes processing transition, and deletes via DELETE endpoint',
    async () => {
      const app = await createTestApp();

      const sampleWebp = Buffer.from(
        'UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=',
        'base64',
      );

      const presignRes = await request(app)
        .post(`/v1/listings/${listingAId}/media/presign`)
        .set('Authorization', `Bearer ${agentAToken}`)
        .send({ contentType: 'image/webp', sizeBytes: sampleWebp.length });
      expect(presignRes.status).toBe(201);

      const { mediaId, uploadUrl, storageKey, requiredHeaders } = presignRes.body as {
        mediaId: string;
        uploadUrl: string;
        storageKey: string;
        requiredHeaders: Record<string, string>;
      };

      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: requiredHeaders,
        body: sampleWebp,
      });
      expect(putRes.status).toBe(200);

      const queueAddSpy = vi.spyOn(mediaQueue, 'add');

      const completeRes = await request(app)
        .post(`/v1/listings/${listingAId}/media/complete`)
        .set('Authorization', `Bearer ${agentAToken}`)
        .send({ mediaId });

      expect(completeRes.status).toBe(200);
      expect(completeRes.body).toMatchObject({
        id: mediaId,
        status: 'processing',
      });
      expect(queueAddSpy).toHaveBeenCalledWith('image-process', {
        mediaId,
        listingId: listingAId,
        storageKey,
      });

      const deleteRes = await request(app)
        .delete(`/v1/listings/${listingAId}/media/${mediaId}`)
        .set('Authorization', `Bearer ${agentAToken}`);
      expect(deleteRes.status).toBe(204);

      const afterDelete = await headObject(storageKey);
      expect(afterDelete.exists).toBe(false);
    },
  );

  it('DELETE /v1/listings/{id}/media/{mediaId} enforces cross-tenant isolation (404) and deletes for owner (204)', async () => {
    const app = await createTestApp();

    const presignRes = await request(app)
      .post(`/v1/listings/${listingAId}/media/presign`)
      .set('Authorization', `Bearer ${agentAToken}`)
      .send({ contentType: 'image/jpeg', sizeBytes: 1024 });
    expect(presignRes.status).toBe(201);
    const { mediaId, storageKey } = presignRes.body as {
      mediaId: string;
      storageKey: string;
    };

    // Cross-tenant delete attempt -> 404
    const crossTenantRes = await request(app)
      .delete(`/v1/listings/${listingAId}/media/${mediaId}`)
      .set('Authorization', `Bearer ${agentBToken}`)
      .set('X-Tenant-Id', tenantAId);
    expect(crossTenantRes.status).toBe(404);

    // Owner delete -> 204
    const deletedKeys: string[] = [];
    mockS3Send((command) => {
      if (command instanceof DeleteObjectCommand && command.input.Key) {
        deletedKeys.push(command.input.Key);
      }
      return Promise.resolve({});
    });

    const ownerDeleteRes = await request(app)
      .delete(`/v1/listings/${listingAId}/media/${mediaId}`)
      .set('Authorization', `Bearer ${agentAToken}`);
    expect(ownerDeleteRes.status).toBe(204);
    expect(deletedKeys).toContain(storageKey);

    const remainingRows = await db
      .select({ id: listingMedia.id })
      .from(listingMedia)
      .where(eq(listingMedia.id, mediaId));
    expect(remainingRows).toHaveLength(0);
  });
});
