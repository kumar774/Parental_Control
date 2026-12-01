import crypto from 'node:crypto';
import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { eq, and, inArray, sql, desc } from 'drizzle-orm';
import { db } from '../../db/index';
import { childDevices, childDeviceConsents, pairingSessions, childDeviceTokens, parentUsers, parentVerificationTokens } from '../../db/schema/parental-control';
import { env } from '../../config/env';
import { createParentRateLimiter } from '../../middleware/parent-rate-limiter';
import { requireChildDeviceAuth, ChildDeviceJwtPayload } from '../../middleware/child-auth.guard';
import {
  ackChildWithDeviceAuth,
  restoreBinding,
  activateByChildCdkey,
  deviceUsersSignin,
  probeChildCdkey,
  matchDeviceIdentifierCondition,
  claimQrEnrollment,
  getPendingQrClaim,
  pairingEventBus,
  hashRecoveryCode,
  invalidateDeviceRecoveryTokens,
} from '../../services/enrollment.service';
import { sha256 } from '../../utils/crypto-vault';

const childPairSessionRateLimiter = createParentRateLimiter({
  windowSeconds: 3600,
  maxRequests: 30,
  prefix: 'rl:child_pair_session',
});

const childPairAttemptRateLimiter = createParentRateLimiter({
  windowSeconds: 900,
  maxRequests: 10,
  prefix: 'rl:child_pair_attempt',
});

const childPairStatusRateLimiter = createParentRateLimiter({
  windowSeconds: 60,
  maxRequests: 60,
  prefix: 'rl:child_pair_status',
});

export const childRoutes: FastifyPluginAsync = async (app: FastifyInstance) => {
  app.setErrorHandler((err: any, _request, reply) => {
    const statusCode = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    return reply.status(statusCode).send({
      statusCode,
      error: statusCode === 404 ? 'Not Found' : statusCode === 409 ? 'Conflict' : statusCode === 410 ? 'Gone' : statusCode === 403 ? 'Forbidden' : statusCode === 400 ? 'Bad Request' : 'Error',
      ...(err.errorCode ? { code: err.errorCode } : {}),
      message: err.message || 'Child enrollment request failed',
    });
  });

  app.post('/device/restore-binding', { preHandler: [childPairAttemptRateLimiter] }, async (request, reply) => {
    const schema = z.object({
      hardwareId: z.string().min(4).max(64),
      installationId: z.string().uuid().optional(),
      deviceBrand: z.string().max(64).optional(),
      deviceModel: z.string().max(64).optional(),
    });
    const parsed = schema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ message: 'Valid hardwareId required' });
    }
    return restoreBinding(parsed.data.hardwareId, parsed.data.deviceBrand, parsed.data.deviceModel, parsed.data.installationId);
  });

  const recentRecoveryResponses = new Map<string, { expiresAt: number; payload: Record<string, any> }>();

  const childRecoverSchema = z.object({
    hardwareId: z.string().min(4).max(64),
    recoveryCode: z.string().trim().regex(/^[0-9]{6}$/, 'Recovery code must be exactly 6 digits'),
    installationId: z.string().uuid().optional(),
    requestId: z.string().uuid().optional(),
  });

  app.post('/qr-claim/wait', { preHandler: [childPairStatusRateLimiter] }, async (request, reply) => {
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
    const existing = getPendingQrClaim(claimHash);
    if (existing) {
      return { status: 'ready', sessionId: existing.sessionId };
    }

    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      const eventName = `qr_bound:${claimHash}`;

      const onBound = (data: { sessionId: string; deviceId: string }) => {
        if (timer) clearTimeout(timer);
        request.raw.removeListener('close', onClose);
        resolve({ status: 'ready', sessionId: data.sessionId });
      };

      const onClose = () => {
        if (timer) clearTimeout(timer);
        pairingEventBus.removeListener(eventName, onBound);
      };

      pairingEventBus.once(eventName, onBound);
      request.raw.once('close', onClose);

      timer = setTimeout(() => {
        pairingEventBus.removeListener(eventName, onBound);
        request.raw.removeListener('close', onClose);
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

  app.post('/device/recover', { preHandler: [childPairAttemptRateLimiter] }, async (request, reply) => {
    const parsed = childRecoverSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({
        statusCode: 400,
        error: 'Bad Request',
        message: parsed.error.errors[0]?.message || 'Valid hardwareId and 6-digit recoveryCode required',
      });
    }

    const { hardwareId, recoveryCode, installationId, requestId } = parsed.data;
    const cleanSn = hardwareId.trim();

    return db.transaction(async (tx) => {
      // 1. Read-only device snapshot first so we can lock in canonical order: parent -> device -> tokens
      const [deviceSnapshot] = await tx
        .select({ id: childDevices.id, parentId: childDevices.parentId, isUnpaired: childDevices.isUnpaired })
        .from(childDevices)
        .where(
          and(
            matchDeviceIdentifierCondition(cleanSn, installationId),
            eq(childDevices.isUnpaired, false)
          )
        )
        .limit(1);

      if (!deviceSnapshot) {
        return reply.code(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: 'Child device not found or has been unpaired',
        });
      }

      // 2. Lock parent first (consistent with device.routes.ts, refresh, and unbind)
      const [parent] = await tx
        .select({ id: parentUsers.id, status: parentUsers.status })
        .from(parentUsers)
        .where(eq(parentUsers.id, deviceSnapshot.parentId))
        .for('update')
        .limit(1);

      if (!parent || parent.status !== 'active') {
        return reply.code(403).send({
          statusCode: 403,
          error: 'Forbidden',
          message: 'Parent account is inactive or suspended',
        });
      }

      // 3. Lock child device second
      const [device] = await tx
        .select()
        .from(childDevices)
        .where(eq(childDevices.id, deviceSnapshot.id))
        .for('update')
        .limit(1);

      if (!device || device.isUnpaired || device.parentId !== parent.id) {
        return reply.code(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: 'Child device not found or has been unpaired',
        });
      }

      if (device.bindingCompletedAt === null) {
        return reply.code(400).send({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Device enrollment is not finalized. Please complete initial pairing first.',
        });
      }

      // Check short-lived lost-response retry idempotency for the exact same (device, requestId)
      if (requestId) {
        const nowMs = Date.now();
        for (const [k, v] of recentRecoveryResponses.entries()) {
          if (v.expiresAt <= nowMs) recentRecoveryResponses.delete(k);
        }
        const cached = recentRecoveryResponses.get(`${device.id}:${requestId}`);
        if (cached && cached.expiresAt > nowMs) {
          return reply.code(200).send(cached.payload);
        }
      }

      // 4. Lock active pending recovery verification token for this device
      const [recoveryToken] = await tx
        .select()
        .from(parentVerificationTokens)
        .where(
          and(
            eq(parentVerificationTokens.childDeviceId, device.id),
            eq(parentVerificationTokens.parentId, parent.id),
            eq(parentVerificationTokens.type, 'child_device_recovery'),
            eq(parentVerificationTokens.status, 'pending'),
            eq(parentVerificationTokens.isUsed, false)
          )
        )
        .orderBy(desc(parentVerificationTokens.createdAt))
        .for('update')
        .limit(1);

      if (!recoveryToken) {
        return reply.code(400).send({
          statusCode: 400,
          error: 'Bad Request',
          message: 'No active recovery request found. Please generate a recovery code in Parent App.',
        });
      }

      const now = new Date();
      if (recoveryToken.expiresAt.getTime() < now.getTime()) {
        await tx
          .update(parentVerificationTokens)
          .set({ isUsed: true, status: 'expired', usedAt: now })
          .where(eq(parentVerificationTokens.id, recoveryToken.id));
        return reply.code(400).send({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Recovery code has expired. Please request a new recovery code in Parent App.',
        });
      }

      if (recoveryToken.attempts >= recoveryToken.maxAttempts) {
        return reply.code(429).send({
          statusCode: 429,
          error: 'Too Many Requests',
          message: 'Too many incorrect attempts. Please generate a new recovery code in Parent App.',
        });
      }

      const expectedHash = hashRecoveryCode(device.id, recoveryCode);
      const isMatch =
        recoveryToken.tokenHash.length === expectedHash.length &&
        crypto.timingSafeEqual(Buffer.from(recoveryToken.tokenHash, 'hex'), Buffer.from(expectedHash, 'hex'));

      if (!isMatch) {
        await tx
          .update(parentVerificationTokens)
          .set({ attempts: sql`${parentVerificationTokens.attempts} + 1` })
          .where(eq(parentVerificationTokens.id, recoveryToken.id));

        return reply.code(400).send({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Invalid recovery code. Please check the code and try again.',
        });
      }

      // 5. Code matched! Single-use: consume recovery token immediately
      await tx
        .update(parentVerificationTokens)
        .set({ isUsed: true, status: 'used', usedAt: now })
        .where(eq(parentVerificationTokens.id, recoveryToken.id));

      // 6. Revoke all existing credentials for this device with reason 'recovery_reissue'
      await tx
        .update(childDeviceTokens)
        .set({
          isRevoked: true,
          revokedAt: now,
          revocationReason: 'recovery_reissue',
        })
        .where(
          and(
            eq(childDeviceTokens.deviceId, device.id),
            eq(childDeviceTokens.isRevoked, false)
          )
        );

      // 7. Issue replacement credentials for the EXACT SAME child_devices.id
      const jti = crypto.randomUUID();
      const accessToken = jwt.sign(
        { deviceId: device.id, parentId: device.parentId, role: 'child', jti },
        env.JWT_ACCESS_SECRET,
        { expiresIn: '1h' }
      );
      const refreshToken = crypto.randomBytes(32).toString('hex');
      const refreshTokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');

      await tx.insert(childDeviceTokens).values({
        deviceId: device.id,
        parentId: device.parentId,
        currentJti: jti,
        refreshTokenHash,
        isRevoked: false,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      });

      await tx
        .update(childDevices)
        .set({
          lastSeenAt: now,
          ...(installationId ? { installationId } : {}),
        })
        .where(eq(childDevices.id, device.id));

      const responsePayload = {
        statusCode: 200,
        success: true,
        accessToken,
        deviceToken: accessToken,
        refreshToken,
        deviceId: device.id,
        parentId: device.parentId,
        childName: device.childName,
        setupStep: device.setupStep,
      };

      if (requestId) {
        recentRecoveryResponses.set(`${device.id}:${requestId}`, {
          expiresAt: Date.now() + 120_000,
          payload: responsePayload,
        });
      }

      return reply.code(200).send(responsePayload);
    });
  });

  const childActiveSchema = z.object({
    SN: z.string().optional(),
    sn: z.string().optional(),
    Model: z.string().optional(),
    model: z.string().optional(),
    Brand: z.string().optional(),
    brand: z.string().optional(),
    MAC: z.string().optional(),
    mac: z.string().optional(),
    Cdkey: z.string().optional(),
    cdkey: z.string().optional(),
    IsGuardUserActive: z.boolean().optional(),
    isGuardUserActive: z.boolean().optional(),
  });

  const handleChildActive = async (request: any, reply: any) => {
    const parsed = childActiveSchema.safeParse(request.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ statusCode: 400, message: 'Invalid payload' });
    }
    const b = parsed.data;
    const sn = b.SN || b.sn;
    const cdkey = b.Cdkey || b.cdkey;
    if (!sn || !cdkey) {
      return reply.code(400).send({ statusCode: 400, message: 'SN and Cdkey are required' });
    }
    return activateByChildCdkey({
      sn,
      cdkey,
      brand: b.Brand || b.brand,
      model: b.Model || b.model,
      mac: b.MAC || b.mac,
      isGuardUserActive: b.IsGuardUserActive ?? b.isGuardUserActive ?? true,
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

  const childSigninSchema = z.object({
    SN: z.string().optional(),
    sn: z.string().optional(),
    hardwareId: z.string().optional(),
    installationId: z.string().uuid().optional(),
    installation_id: z.string().uuid().optional(),
    Model: z.string().optional(),
    model: z.string().optional(),
    Brand: z.string().optional(),
    brand: z.string().optional(),
    MAC: z.string().optional(),
    mac: z.string().optional(),
    Timestamp: z.union([z.number(), z.string()]).optional(),
    timestamp: z.union([z.number(), z.string()]).optional(),
  });

  const handleChildSignin = async (request: any, reply: any) => {
    const parsed = childSigninSchema.safeParse(request.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ statusCode: 400, message: 'Invalid payload' });
    }
    const b = parsed.data;
    const sn = b.SN || b.sn || b.hardwareId;
    if (!sn) {
      return reply.code(400).send({ statusCode: 400, message: 'SN is required' });
    }
    return deviceUsersSignin({
      sn,
      brand: b.Brand || b.brand,
      model: b.Model || b.model,
      mac: b.MAC || b.mac,
      installationId: b.installationId || b.installation_id,
    });
  };

  app.post('/device-users/signin', { preHandler: [childPairStatusRateLimiter] }, handleChildSignin);
  app.post('/device/probe-hardware', { preHandler: [childPairStatusRateLimiter] }, handleChildSignin);

  // Durable child credentials can prove receipt even if the short-lived
  // polling capability expired or was retired by an upgrade.
  app.post('/setup/ack', {preHandler:[requireChildDeviceAuth,childPairSessionRateLimiter]}, async (request,reply) => {
    const body = z.object({sessionId:z.string().uuid()}).safeParse(request.body);
    if (!body.success) return reply.code(400).send({message:'Invalid session'});
    const device = request.childDevice!;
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
      await tx.insert(childDeviceConsents).values({ childDeviceId: device.id, policyVersion: parsed.data.policyVersion })
        .onConflictDoNothing({ target: [childDeviceConsents.childDeviceId, childDeviceConsents.policyVersion] });
      const [consent] = await tx.select({ policyVersion: childDeviceConsents.policyVersion, consentedAt: childDeviceConsents.consentedAt })
        .from(childDeviceConsents).where(and(eq(childDeviceConsents.childDeviceId, device.id), eq(childDeviceConsents.policyVersion, parsed.data.policyVersion))).limit(1);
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

          if (!isRecentRotation) {
            // genuine replay attack or expired token presented: revoke all active tokens for device
            await tx
              .update(childDeviceTokens)
              .set({ isRevoked: true, revokedAt: new Date(), revocationReason: 'replay_detected' })
              .where(eq(childDeviceTokens.deviceId, tokenRecord.deviceId));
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
            lastUsedAt: new Date(),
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
    const bodyRefreshToken = parsed.success ? parsed.data.refreshToken : undefined;
    const authHeader = request.headers.authorization;

    return db.transaction(async (tx) => {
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
        return reply.status(401).send({
          statusCode: 401,
          error: 'Unauthorized',
          message: 'Authentication required to unpair device (valid access token or refresh token required)',
        });
      }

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
        return reply.status(404).send({
          statusCode: 404,
          error: 'Not Found',
          message: 'Child device not found',
        });
      }

      const [tokenRecord] = await tx.select().from(childDeviceTokens)
        .where(and(eq(childDeviceTokens.id, candidateTokenId!), eq(childDeviceTokens.deviceId, device.id), eq(childDeviceTokens.parentId, candidateParentId!)))
        .for('update').limit(1);
      if (!tokenRecord) {
        return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', message: 'Authentication required to unpair device' });
      }

      // Idempotent: if device already unpaired, return explicit unpair status
      if (device.isUnpaired) {
        if (!candidateWasRefresh || !tokenRecord.isRevoked || tokenRecord.revocationReason !== 'child_unpair') {
          return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', message: 'Device association was removed by its parent' });
        }
        return reply.status(200).send({
          statusCode: 200,
          status: 'unpaired',
          message: 'Device already unpaired',
          deviceId: device.id,
        });
      }
      if (tokenRecord.isRevoked) {
        return reply.status(401).send({ statusCode: 401, error: 'Unauthorized', message: 'Device credentials have been revoked' });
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
      // Invalidate any active recovery codes for this device
      await invalidateDeviceRecoveryTokens(tx, device.id);
      for (const k of recentRecoveryResponses.keys()) {
        if (k.startsWith(`${device.id}:`)) recentRecoveryResponses.delete(k);
      }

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
        .set({ status: 'canceled' })
        .where(
          and(
            eq(pairingSessions.childDeviceId, device.id),
            inArray(pairingSessions.status, ['pending', 'connecting'])
          )
        );

      return reply.status(200).send({
        statusCode: 200,
        status: 'unpaired',
        message: 'Device unpaired and credentials revoked successfully',
        deviceId: device.id,
      });
    });
  });
};
