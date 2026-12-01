import crypto from 'node:crypto';
import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { eq, and, inArray, sql, desc } from 'drizzle-orm';
import { db } from '../../db/index';
import { childDevices, consents, pairingSessions, childDeviceTokens, parentUsers } from '../../db/schema/parental-control';
import { env } from '../../config/env';
import { createParentRateLimiter } from '../../middleware/parent-rate-limiter';
import { requireChildDeviceAuth, ChildDeviceJwtPayload } from '../../middleware/child-auth.guard';
import {
  ackChildWithDeviceAuth,
  restoreBinding,
  activateByChildCdkey,
  deviceUsersSignin,
  probeChildCdkey,
  claimQrEnrollment,
  pairingEventBus,
} from '../../services/enrollment.service';
import { sha256 } from '../../utils/crypto-vault';

const childPairAttemptRateLimiter = createParentRateLimiter({
  windowSeconds: 60,
  maxRequests: 5,
  cooldownSeconds: 300,
  prefix: 'rl:child_pair_attempt',
});

export const childRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.setErrorHandler((err: any, request, reply) => {
    const statusCode = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (statusCode >= 500) {
      // Avoid exposing database internals while preserving existing HTTP failure semantics.
      const dbCode = err.code ?? err.cause?.code;
      request.log.error({ code: dbCode, route: request.routeOptions.url }, 'Enrollment request failed');
      const unavailable = dbCode === '42703' || dbCode === '42P01';
      return reply.status(unavailable ? 503 : statusCode).send({
        statusCode: unavailable ? 503 : statusCode,
        error: unavailable ? 'Service Unavailable' : 'Internal Server Error',
        message: 'Pairing service temporarily unavailable. Please try again.',
        ...(unavailable ? { code: 'PAIRING_SCHEMA_UNAVAILABLE' } : {}),
      });
    }
    return reply.status(statusCode).send({
      statusCode,
      error: statusCode === 404 ? 'Not Found' : statusCode === 409 ? 'Conflict' : statusCode === 410 ? 'Gone' : statusCode === 403 ? 'Forbidden' : statusCode === 400 ? 'Bad Request' : 'Error',
      ...(err.errorCode ? { code: err.errorCode } : {}),
      message: err.message || 'Child enrollment request failed',
    });
  });

  const devicePayloadSchema = z.object({
    sn: z.string().min(4).max(64).optional(),
    installationId: z.string().uuid().optional(),
    brand: z.string().max(100).optional(),
    model: z.string().max(255).optional(),
    manufacturer: z.string().max(100).optional(),
    mac: z.string().max(64).optional(),
    osVersion: z.string().max(100).optional(),
    appVersion: z.string().max(100).optional(),
    mdmType: z.string().max(50).optional(),
    channel: z.string().max(50).optional(),
    countryCode: z.string().max(16).optional(),
    cdkey: z.string().optional(),
    isGuardUserActive: z.boolean().optional(),
    operationToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    timestamp: z.union([z.number(), z.string()]).optional(),
  });

  function normalizeDeviceBody(raw: unknown) {
    const b = (raw && typeof raw === 'object' ? raw : {}) as Record<string, any>;
    return {
      sn: b.sn ?? b.SN ?? b.hardwareId,
      installationId: b.installationId ?? b.installation_id,
      brand: b.brand ?? b.Brand ?? b.deviceBrand,
      model: b.model ?? b.Model ?? b.deviceModel,
      manufacturer: b.manufacturer ?? b.Manufacturer,
      mac: b.mac ?? b.MAC,
      osVersion: b.osVersion ?? b.OS,
      appVersion: b.appVersion ?? b.APP,
      mdmType: b.mdmType ?? b.MdmType,
      channel: b.channel ?? b.Channel,
      countryCode: b.countryCode ?? b.CN,
      cdkey: b.cdkey ?? b.Cdkey,
      isGuardUserActive: b.isGuardUserActive ?? b.IsGuardUserActive,
      operationToken: b.operationToken,
      timestamp: b.timestamp ?? b.Timestamp,
    };
  }

  const handleRestoreOrCheckCreate = async (request: any, reply: any) => {
    const parsed = devicePayloadSchema.safeParse(normalizeDeviceBody(request.body));
    if (!parsed.success || !parsed.data.sn) {
      return reply.code(400).send({ message: 'Valid hardwareId or SN required' });
    }
    const d = parsed.data;
    return restoreBinding(d.sn!, d.brand, d.model, d.installationId, {
      manufacturer: d.manufacturer,
      mac: d.mac,
      osVersion: d.osVersion,
      appVersion: d.appVersion,
      mdmType: d.mdmType,
      channel: d.channel,
      countryCode: d.countryCode,
    });
  };

  app.post('/device/restore-binding', handleRestoreOrCheckCreate);
  app.post('/device/check-create', handleRestoreOrCheckCreate);

  app.post('/qr-claim/wait', async (request, reply) => {
    const schema = z.object({
      sn: z.string().min(4).max(64),
      claimToken: z.string().min(16).max(256),
      installationId: z.string().uuid().optional(),
    });
    const parsed = schema.safeParse(request.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ statusCode: 400, message: 'Valid sn and claimToken required' });
    }
    const claimHash = sha256(parsed.data.claimToken.trim());
    const [existing] = await db
      .select({ id: pairingSessions.id, status: pairingSessions.status, acknowledgedAt: pairingSessions.acknowledgedAt })
      .from(pairingSessions)
      .where(eq(pairingSessions.qrClaimHash, claimHash))
      .limit(1);
    if (existing && existing.acknowledgedAt === null && ['connecting', 'paired'].includes(existing.status)) {
      return { status: 'ready', sessionId: existing.id };
    }

    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const eventName = `qr_bound:${claimHash}`;

      const onBound = (data: { sessionId: string; deviceId: string }) => {
        if (timer) clearTimeout(timer);
        reply.raw.removeListener('close', onClose);
        resolve({ status: 'ready', sessionId: data.sessionId });
      };

      const onClose = () => {
        if (timer) clearTimeout(timer);
        pairingEventBus.removeListener(eventName, onBound);
        resolve({ status: 'waiting' });
      };

      pairingEventBus.once(eventName, onBound);
      reply.raw.once('close', onClose);

      timer = setTimeout(() => {
        pairingEventBus.removeListener(eventName, onBound);
        reply.raw.removeListener('close', onClose);
        resolve({ status: 'waiting' });
      }, 25000);
    });
  });

  app.post('/qr-claim', { preHandler: [childPairAttemptRateLimiter] }, async (request, reply) => {
    const schema = z.object({
      sn: z.string().min(4).max(64),
      claimToken: z.string().min(16).max(256),
      installationId: z.string().uuid().optional(),
    });
    const parsed = schema.safeParse(request.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ statusCode: 400, message: 'Valid sn and claimToken required' });
    }
    return claimQrEnrollment(parsed.data);
  });

  const handleChildActive = async (request: any, reply: any) => {
    const parsed = devicePayloadSchema.safeParse(normalizeDeviceBody(request.body));
    if (!parsed.success) {
      return reply.code(400).send({ statusCode: 400, message: 'Invalid payload' });
    }
    const b = parsed.data;
    if (!b.sn || !b.cdkey) {
      return reply.code(400).send({ statusCode: 400, message: 'SN and Cdkey are required' });
    }
    return activateByChildCdkey({
      sn: b.sn,
      cdkey: b.cdkey,
      brand: b.brand,
      model: b.model,
      manufacturer: b.manufacturer,
      mac: b.mac,
      osVersion: b.osVersion,
      appVersion: b.appVersion,
      mdmType: b.mdmType,
      channel: b.channel,
      countryCode: b.countryCode,
      isGuardUserActive: b.isGuardUserActive ?? true,
      operationToken: b.operationToken,
    });
  };

  app.post('/systems/active', { preHandler: [childPairAttemptRateLimiter] }, handleChildActive);
  app.post('/device/activate-code', { preHandler: [childPairAttemptRateLimiter] }, handleChildActive);

  const childProbeSchema = z.object({
    Cdkey: z.string().optional(),
    cdkey: z.string().optional(),
  });

  app.post('/systems/probe', { preHandler: [childPairAttemptRateLimiter] }, async (request, reply) => {
    const parsed = childProbeSchema.safeParse(request.body || {});
    if (!parsed.success) return reply.code(400).send({ statusCode: 400, message: 'Invalid payload' });
    const cdkey = parsed.data.Cdkey || parsed.data.cdkey;
    if (!cdkey) return reply.code(400).send({ statusCode: 400, message: 'Cdkey is required' });
    return probeChildCdkey({ cdkey });
  });

  const handleChildSignin = async (request: any, reply: any) => {
    const parsed = devicePayloadSchema.safeParse(normalizeDeviceBody(request.body));
    if (!parsed.success) {
      return reply.code(400).send({ statusCode: 400, message: 'Invalid payload' });
    }
    const b = parsed.data;
    if (!b.sn) {
      return reply.code(400).send({ statusCode: 400, message: 'SN is required' });
    }
    return deviceUsersSignin({
      sn: b.sn,
      brand: b.brand,
      model: b.model,
      manufacturer: b.manufacturer,
      mac: b.mac,
      osVersion: b.osVersion,
      appVersion: b.appVersion,
      mdmType: b.mdmType,
      channel: b.channel,
      countryCode: b.countryCode,
      installationId: b.installationId,
    });
  };

  app.post('/device-users/signin', handleChildSignin);
  app.post('/device/probe-hardware', handleChildSignin);

  // Durable child credentials can prove receipt even if the short-lived
  // polling capability expired or was retired by an upgrade.
  app.post('/setup/ack', {preHandler:[requireChildDeviceAuth]}, async (request,reply) => {
    const body = z.object({sessionId:z.string().uuid()}).safeParse(request.body);
    if (!body.success) return reply.code(400).send({message:'Invalid session'});
    const device = request.childDevice!;
    if (request.childTokenRecord?.pairingSessionId !== body.data.sessionId) {
      return reply.code(409).send({ code: 'ENROLLMENT_STALE_SESSION', message: 'Credentials do not authorize this enrollment session' });
    }
    return ackChildWithDeviceAuth(device.id, device.parentId, body.data.sessionId);
  });

  app.get('/setup', {preHandler:[requireChildDeviceAuth]}, async request => ({
    status:'associated',deviceId:request.childDevice!.id,parentId:request.childDevice!.parentId,
  }));

  app.post('/consent', { preHandler: [requireChildDeviceAuth] }, async (request, reply) => {
    const parsed = z.object({ policyVersion: z.literal('v1.0') }).safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ message: 'Unsupported child policy version' });
    const device = request.childDevice!;
    return db.transaction(async (tx) => {
      const [parent] = await tx.select({ id: parentUsers.id }).from(parentUsers)
        .where(and(eq(parentUsers.id, device.parentId), eq(parentUsers.status, 'active'))).for('update').limit(1);
      if (!parent) return reply.code(403).send({ message: 'Parent account is no longer active' });
      const [activeDevice] = await tx.select({ id: childDevices.id })
        .from(childDevices).where(and(eq(childDevices.id, device.id), eq(childDevices.parentId, device.parentId), eq(childDevices.isUnpaired, false)))
        .for('update').limit(1);
      if (!activeDevice) return reply.code(403).send({ message: 'Device association is no longer active' });
      await tx.insert(consents).values({
        subjectType: 'child_device',
        childDeviceId: device.id,
        consentType: 'child_device_policy',
        policyVersion: parsed.data.policyVersion,
      }).onConflictDoNothing({
        target: [consents.childDeviceId, consents.policyVersion],
        where: sql`${consents.subjectType} = 'child_device'`,
      });
      const [consent] = await tx.select({ policyVersion: consents.policyVersion, consentedAt: consents.consentedAt })
        .from(consents).where(and(eq(consents.subjectType, 'child_device'), eq(consents.childDeviceId, device.id), eq(consents.policyVersion, parsed.data.policyVersion))).limit(1);
      if (!consent) throw new Error('Child consent receipt could not be stored');
      return { consentVerified: true, policyVersion: consent.policyVersion, consentedAt: consent.consentedAt.toISOString() };
    });
  });


  /**
   * POST /api/v1/child/refresh-token
   * Rotating refresh credential exchange:
   * Uses SELECT ... FOR UPDATE inside db.transaction to serialize concurrent rotations.
   * Re-verifies hash, expiration, revocation, device state, and parent state.
   * Performs conditional update (WHERE id = ? AND is_revoked = false) ensuring exactly 1 row updated.
   * Issues replacement credential with single active refresh token guarantee.
   */
  app.post('/refresh-token', async (request, reply) => {
    const childRefreshTokenSchema = z.object({
      refreshToken: z.string().min(16, 'Valid refresh token is required'),
      deviceId: z.string().uuid().optional(),
    });

    const parsed = childRefreshTokenSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.status(400).send({
        statusCode: 400,
        error: 'Bad Request',
          code: 'INVALID_REFRESH_REQUEST',
        message: parsed.error.errors[0]?.message || 'Invalid refresh token payload',
      });
    }

    const { refreshToken } = parsed.data;
    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');

    try {
      const [candidate] = await db.select({ id: childDeviceTokens.id, deviceId: childDeviceTokens.deviceId, parentId: childDeviceTokens.parentId })
        .from(childDeviceTokens).where(eq(childDeviceTokens.refreshTokenHash, tokenHash)).limit(1);
      if (!candidate) {
        return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', code: 'REFRESH_TOKEN_INVALID', message: 'Invalid or already rotated refresh token' });
      }

      const result = await db.transaction(async (tx) => {
        // Lock in association order: parent -> device -> token. Unpair/removal and restore use
        // the same order, preventing token-first deadlocks and serializing suspension with rotation.
        const [parent] = await tx.select({ status: parentUsers.status }).from(parentUsers)
          .where(eq(parentUsers.id, candidate.parentId)).for('update').limit(1);
        if (!parent || parent.status !== 'active') {
          return { error: 'Parent account is suspended or inactive', status: 403, code: 'PARENT_INACTIVE' };
        }

        const [device] = await tx.select({ id: childDevices.id, parentId: childDevices.parentId, isUnpaired: childDevices.isUnpaired })
          .from(childDevices).where(eq(childDevices.id, candidate.deviceId)).for('update').limit(1);
        if (!device || device.parentId !== candidate.parentId || device.isUnpaired) {
          return { error: 'Device has been unpaired from parent account', status: 401, code: 'ASSOCIATION_REVOKED' };
        }

        const [tokenRecord] = await tx
          .select()
          .from(childDeviceTokens)
          .where(and(eq(childDeviceTokens.id, candidate.id), eq(childDeviceTokens.refreshTokenHash, tokenHash)))
          .for('update')
          .limit(1);

        if (!tokenRecord || tokenRecord.deviceId !== device.id || tokenRecord.parentId !== candidate.parentId) {
          return { error: 'Invalid or already rotated refresh token', status: 401, code: 'REFRESH_TOKEN_INVALID' };
        }

        // Replay / Revocation check
        if (tokenRecord.isRevoked || new Date(tokenRecord.expiresAt).getTime() < Date.now()) {
          // Grace period check for concurrent rotation:
          // If the token was rotated within the last 1500ms, treat as concurrent rotation race
          // and fail safely without revoking all other device credentials.
          const isRecentRotation =
            tokenRecord.revocationReason === 'rotated' &&
            tokenRecord.revokedAt &&
            Date.now() - new Date(tokenRecord.revokedAt).getTime() < 1500;

          if (!isRecentRotation && tokenRecord.revocationReason === 'rotated' && tokenRecord.pairingSessionId) {
            // A genuine replay can revoke only live credentials in its own enrollment generation.
            await tx.update(childDeviceTokens)
              .set({ isRevoked: true, revokedAt: new Date(), revocationReason: 'replay_detected' })
              .where(and(eq(childDeviceTokens.deviceId, tokenRecord.deviceId),
                eq(childDeviceTokens.parentId, tokenRecord.parentId),
                eq(childDeviceTokens.pairingSessionId, tokenRecord.pairingSessionId),
                eq(childDeviceTokens.isRevoked, false)));
          } else if (!tokenRecord.isRevoked) {
            // Expiration is not evidence of an attack on other credentials.
            await tx.update(childDeviceTokens)
              .set({ isRevoked: true, revokedAt: new Date(), revocationReason: 'expired' })
              .where(and(eq(childDeviceTokens.id, tokenRecord.id), eq(childDeviceTokens.isRevoked, false)));
          }

          return {
            error: isRecentRotation
              ? 'Refresh token was already rotated concurrently'
              : 'Refresh token has been revoked or expired',
            status: 401,
            code: isRecentRotation ? 'REFRESH_TOKEN_ROTATION_RACE' : 'REFRESH_TOKEN_REVOKED',
          };
        }

        // Conditional update ensures exactly 1 row transitioned from isRevoked = false to true
        const updated = await tx
          .update(childDeviceTokens)
          .set({
            isRevoked: true,
            revokedAt: new Date(),
            revocationReason: 'rotated',
            updatedAt: new Date(),
          })
          .where(
            and(
              eq(childDeviceTokens.id, tokenRecord.id),
              eq(childDeviceTokens.isRevoked, false)
            )
          )
          .returning({ id: childDeviceTokens.id });

        if (!updated || updated.length === 0) {
          return { error: 'Refresh token was already rotated concurrently', status: 401, code: 'REFRESH_TOKEN_ROTATION_RACE' };
        }

        // Single active refresh token guarantee: revoke any other active tokens for this device
        await tx
          .update(childDeviceTokens)
          .set({
            isRevoked: true,
            revokedAt: new Date(),
            revocationReason: 'rotated_superseded',
          })
          .where(
            and(
              eq(childDeviceTokens.deviceId, tokenRecord.deviceId),
              eq(childDeviceTokens.isRevoked, false)
            )
          );

        // Mint replacement credentials
        const newJti = crypto.randomUUID();
        const newAccessToken = jwt.sign(
          { deviceId: tokenRecord.deviceId, parentId: tokenRecord.parentId, role: 'child', jti: newJti },
          env.JWT_ACCESS_SECRET,
          { expiresIn: '1h' }
        );

        const newRefreshToken = crypto.randomBytes(32).toString('hex');
        const newRefreshTokenHash = crypto.createHash('sha256').update(newRefreshToken).digest('hex');

        await tx.insert(childDeviceTokens).values({
          deviceId: tokenRecord.deviceId,
          parentId: tokenRecord.parentId,
          pairingSessionId: tokenRecord.pairingSessionId,
          refreshTokenHash: newRefreshTokenHash,
          currentJti: newJti,
          isRevoked: false,
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
        });

        return {
          accessToken: newAccessToken,
          deviceToken: newAccessToken,
          refreshToken: newRefreshToken,
          expiresInSeconds: 3600,
        };
      });

      if ('error' in result) {
        const code = result.status || 401;
        return reply.status(code).send({
          statusCode: code,
          error: code === 403 ? 'Forbidden' : 'Unauthorized',
          code: result.code,
          message: result.error,
        });
      }

      return reply.status(200).send({
        statusCode: 200,
        ...result,
      });
    } catch (err: any) {
      return reply.status(500).send({
        statusCode: 500,
        error: 'Internal Server Error',
        message: err.message || 'Failed to rotate refresh token',
      });
    }
  });

  /**
   * POST /api/v1/child/heartbeat
   * Authenticated periodic heartbeat from Child App.
   * Updates lastSeenAt and battery/accessibility telemetry.
   * Rejects revoked or unpaired credentials with HTTP 401.
   */
  app.post('/heartbeat', { preHandler: [requireChildDeviceAuth] }, async (request, reply) => {
    const childHeartbeatSchema = z.object({
      batteryPct: z.number().int().min(0).max(100).optional(),
      isCharging: z.boolean().optional(),
      accessibilityHealthy: z.boolean().optional(),
      deviceAdminActive: z.boolean().optional(),
    });

    const device = request.childDevice!;
    const parsed = childHeartbeatSchema.safeParse(request.body || {});

    const updateData: Record<string, any> = {
      lastSeenAt: new Date(),
    };

    if (parsed.success) {
      if (parsed.data.batteryPct !== undefined) updateData.batteryPct = parsed.data.batteryPct;
      if (parsed.data.isCharging !== undefined) updateData.isCharging = parsed.data.isCharging;
      if (parsed.data.accessibilityHealthy !== undefined) updateData.accessibilityHealthy = parsed.data.accessibilityHealthy;
      if (parsed.data.deviceAdminActive !== undefined) updateData.deviceAdminActive = parsed.data.deviceAdminActive;
    }

    await db
      .update(childDevices)
      .set(updateData)
      .where(eq(childDevices.id, device.id));

    return reply.status(200).send({
      statusCode: 200,
      status: 'ok',
      deviceId: device.id,
      serverTime: new Date().toISOString(),
    });
  });

  /**
   * POST /api/v1/child/unpair
   * Authenticated device-side unpair and credential revocation.
   * Supports:
   * 1. Standard Authorization: Bearer <access_token>
   * 2. If access token is expired or omitted, authenticates via valid unrevoked refreshToken payload in body.
   * Transactionally revokes all active device credentials and marks device unpaired.
   * Returns explicit unpair status semantics ({ statusCode: 200, status: 'unpaired', message: '...', deviceId }).
   */
  app.post('/unpair', async (request, reply) => {
    const childUnpairSchema = z.object({
      refreshToken: z.string().min(16).optional(),
      reason: z.string().max(255).optional(),
    });

    const parsed = childUnpairSchema.safeParse(request.body || {});
    if (!parsed.success) return reply.status(400).send({ statusCode: 400, message: 'Invalid unpair payload' });
    const bodyRefreshToken = parsed.data.refreshToken;
    const authHeader = request.headers.authorization;

    const result = await db.transaction(async (tx) => {
      const respond = <T>(statusCode: number, body: T) => ({ statusCode, body });
      let targetDeviceId: string | null = null;
      let candidateTokenId: string | null = null;
      let candidateParentId: string | null = null;
      let candidateWasRefresh = false;

      // Read a candidate first; lock session -> device -> token below, matching removal/ACK order.
      if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.substring(7);
        try {
          const decoded = jwt.verify(token, env.JWT_ACCESS_SECRET) as ChildDeviceJwtPayload;
          if (decoded?.deviceId && decoded?.role === 'child' && decoded?.jti) {
            const [candidate] = await tx
              .select({ id: childDeviceTokens.id, deviceId: childDeviceTokens.deviceId, parentId: childDeviceTokens.parentId, isRevoked: childDeviceTokens.isRevoked })
              .from(childDeviceTokens)
              .where(
                and(
                  eq(childDeviceTokens.deviceId, decoded.deviceId),
                  eq(childDeviceTokens.currentJti, decoded.jti),
                  eq(childDeviceTokens.isRevoked, false)
                )
              )
              .limit(1);

            if (candidate) {
              targetDeviceId = candidate.deviceId;
              candidateTokenId = candidate.id;
              candidateParentId = candidate.parentId;
            }
          }
        } catch (_e) {
          // Access token expired or invalid; fallback to refresh token if provided
        }
      }

      // Refresh-token lookup also stays read-only until the session/device rows are locked.
      if (!targetDeviceId && bodyRefreshToken) {
        const tokenHash = crypto.createHash('sha256').update(bodyRefreshToken).digest('hex');
        const [candidate] = await tx
          .select({ id: childDeviceTokens.id, deviceId: childDeviceTokens.deviceId, parentId: childDeviceTokens.parentId, isRevoked: childDeviceTokens.isRevoked, revocationReason: childDeviceTokens.revocationReason })
          .from(childDeviceTokens)
          .where(
            and(
              eq(childDeviceTokens.refreshTokenHash, tokenHash),
              sql`${childDeviceTokens.expiresAt} > NOW()`
            )
          )
          .limit(1);

        if (candidate && (!candidate.isRevoked || candidate.revocationReason === 'child_unpair')) {
          targetDeviceId = candidate.deviceId;
          candidateTokenId = candidate.id;
          candidateParentId = candidate.parentId;
          candidateWasRefresh = true;
        }
      }

      if (!targetDeviceId) {
        return respond(401, {
          statusCode: 401,
          error: 'Unauthorized',
          message: 'Authentication required to unpair device (valid access token or refresh token required)',
        });
      }

      // Use the same parent -> session -> device -> credential lock order as enrollment.
      await tx.select({ id: parentUsers.id }).from(parentUsers)
        .where(eq(parentUsers.id, candidateParentId!)).for('update').limit(1);

      // Pairing ACK and retirement lock session rows before the device row.
      await tx.select({ id: pairingSessions.id }).from(pairingSessions)
        .where(and(eq(pairingSessions.childDeviceId, targetDeviceId), inArray(pairingSessions.status, ['pending', 'connecting'])))
        .orderBy(desc(pairingSessions.createdAt)).for('update');

      const [device] = await tx
        .select()
        .from(childDevices)
        .where(eq(childDevices.id, targetDeviceId))
        .for('update')
        .limit(1);

      if (!device) {
        return respond(404, {
          statusCode: 404,
          error: 'Not Found',
          message: 'Child device not found',
        });
      }

      const [tokenRecord] = await tx.select().from(childDeviceTokens)
        .where(and(eq(childDeviceTokens.id, candidateTokenId!), eq(childDeviceTokens.deviceId, device.id), eq(childDeviceTokens.parentId, candidateParentId!)))
        .for('update').limit(1);
      if (!tokenRecord || device.parentId !== candidateParentId || (candidateWasRefresh && tokenRecord.expiresAt.getTime() <= Date.now())) {
        return respond(401, { statusCode: 401, error: 'Unauthorized', message: 'Authentication required to unpair device' });
      }

      // Idempotent: if device already unpaired, return explicit unpair status
      if (device.isUnpaired) {
        if (!candidateWasRefresh || !tokenRecord.isRevoked || tokenRecord.revocationReason !== 'child_unpair') {
          return respond(401, { statusCode: 401, error: 'Unauthorized', message: 'Device association was removed by its parent' });
        }
        return respond(200, {
          statusCode: 200,
          status: 'unpaired',
          message: 'Device already unpaired',
          deviceId: device.id,
        });
      }
      if (tokenRecord.isRevoked) {
        return respond(401, { statusCode: 401, error: 'Unauthorized', message: 'Device credentials have been revoked' });
      }

      // 1. Revoke all active credentials for device (preserving historical revocation reasons)
      await tx
        .update(childDeviceTokens)
        .set({
          isRevoked: true,
          revokedAt: new Date(),
          revocationReason: 'child_unpair',
        })
        .where(and(eq(childDeviceTokens.deviceId, device.id), eq(childDeviceTokens.isRevoked, false)));
      // 2. Mark device record as unpaired
      await tx
        .update(childDevices)
        .set({
          isUnpaired: true,
          unpairedAt: new Date(),
        })
        .where(eq(childDevices.id, device.id));

      // 3. Clear any active unfinished pairing sessions (preserve historical paired sessions)
      await tx
        .update(pairingSessions)
        .set({ status: 'canceled', qrClaimHash: null })
        .where(
          and(
            eq(pairingSessions.childDeviceId, device.id),
            inArray(pairingSessions.status, ['pending', 'connecting'])
          )
        );

      return respond(200, {
        statusCode: 200,
        status: 'unpaired',
        message: 'Device unpaired and credentials revoked successfully',
        deviceId: device.id,
      });
    });
    return reply.status(result.statusCode).send(result.body);
  });
};
