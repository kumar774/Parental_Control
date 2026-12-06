import crypto from 'node:crypto';
import { FastifyInstance, FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { eq, and, sql } from 'drizzle-orm';
import { db } from '../../db/index';
import { childDevices, consents, pairingSessions, childDeviceTokens, parentUsers } from '../../db/schema/parental-control';
import { env } from '../../config/env';
import { createParentRateLimiter } from '../../middleware/parent-rate-limiter';
import { requireChildDeviceAuth } from '../../middleware/child-auth.guard';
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
    widevineId: z.string().max(128).optional(),
    cdkey: z.string().optional(),
    isGuardUserActive: z.boolean().optional(),
    operationToken: z.string().regex(/^[a-f0-9]{64}$/).optional(),
    timestamp: z.union([z.number(), z.string()]).optional(),
    sign: z.string().max(128).optional(),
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
      widevineId: b.widevineId ?? b.widevine_id ?? b.WidevineId,
      cdkey: b.cdkey ?? b.Cdkey,
      isGuardUserActive: b.isGuardUserActive ?? b.IsGuardUserActive,
      operationToken: b.operationToken,
      timestamp: b.timestamp ?? b.Timestamp,
      sign: b.sign ?? b.Sign,
    };
  }

  function verifyChildSignedRequest(params: {
    sn: string;
    widevineId?: string;
    timestamp?: number | string;
    sign?: string;
  }): { ok: true } | { ok: false; status: number; code: string; message: string } {
    if (params.timestamp === undefined || params.timestamp === null || String(params.timestamp).trim() === '') {
      return { ok: false, status: 401, code: 'REQUEST_TIMESTAMP_EXPIRED', message: 'Valid request timestamp is required' };
    }
    const rawTsStr = String(params.timestamp).trim();
    const numericTs = Number(rawTsStr);
    if (!Number.isFinite(numericTs) || numericTs <= 0) {
      return { ok: false, status: 401, code: 'REQUEST_TIMESTAMP_EXPIRED', message: 'Malformed request timestamp' };
    }
    const tsMs = numericTs < 1_000_000_000_000 ? numericTs * 1000 : numericTs;
    if (Math.abs(Date.now() - tsMs) > 5 * 60 * 1000) {
      return { ok: false, status: 401, code: 'REQUEST_TIMESTAMP_EXPIRED', message: 'Request timestamp outside 5-minute window' };
    }
    const providedSign = (params.sign || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(providedSign)) {
      return { ok: false, status: 401, code: 'INVALID_REQUEST_SIGNATURE', message: 'Valid HMAC request signature is required' };
    }
    const canonical = `${params.sn.trim()}|${(params.widevineId || '').trim()}|${rawTsStr}`;
    const expectedSign = crypto
      .createHmac('sha256', env.CHILD_REQUEST_SIGNING_SECRET)
      .update(canonical)
      .digest('hex');
    const providedBuf = Buffer.from(providedSign, 'hex');
    const expectedBuf = Buffer.from(expectedSign, 'hex');
    if (providedBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(providedBuf, expectedBuf)) {
      return { ok: false, status: 401, code: 'INVALID_REQUEST_SIGNATURE', message: 'Invalid request signature' };
    }
    return { ok: true };
  }

  const handleRestoreOrCheckCreate = async (request: any, reply: any) => {
    const parsed = devicePayloadSchema.safeParse(normalizeDeviceBody(request.body));
    if (!parsed.success || !parsed.data.sn) {
      return reply.code(400).send({ message: 'Valid hardwareId or SN required' });
    }
    const d = parsed.data;
    const sigCheck = verifyChildSignedRequest({
      sn: d.sn!,
      widevineId: d.widevineId,
      timestamp: d.timestamp,
      sign: d.sign,
    });
    if (!sigCheck.ok) {
      return reply.code(sigCheck.status).send({ statusCode: sigCheck.status, code: sigCheck.code, message: sigCheck.message });
    }
    return restoreBinding(d.sn!, d.brand, d.model, d.installationId, {
      manufacturer: d.manufacturer,
      mac: d.mac,
      osVersion: d.osVersion,
      appVersion: d.appVersion,
      mdmType: d.mdmType,
      channel: d.channel,
      countryCode: d.countryCode,
      widevineId: d.widevineId,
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
    const raw = (request.body && typeof request.body === 'object' ? request.body : {}) as Record<string, any>;
    const normalized = normalizeDeviceBody(raw);
    const schema = devicePayloadSchema.extend({
      sn: z.string().min(4).max(64),
      claimToken: z.string().min(16).max(256),
    });
    const parsed = schema.safeParse({ ...normalized, claimToken: raw.claimToken });
    if (!parsed.success) {
      return reply.code(400).send({ statusCode: 400, message: 'Valid sn and claimToken required' });
    }
    const d = parsed.data;
    return claimQrEnrollment({
      sn: d.sn,
      claimToken: d.claimToken,
      installationId: d.installationId,
      widevineId: d.widevineId,
      brand: d.brand,
      model: d.model,
      manufacturer: d.manufacturer,
      mac: d.mac,
      osVersion: d.osVersion,
      appVersion: d.appVersion,
      mdmType: d.mdmType,
      channel: d.channel,
      countryCode: d.countryCode,
    });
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
      widevineId: b.widevineId,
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
    const sigCheck = verifyChildSignedRequest({
      sn: b.sn,
      widevineId: b.widevineId,
      timestamp: b.timestamp,
      sign: b.sign,
    });
    if (!sigCheck.ok) {
      return reply.code(sigCheck.status).send({ statusCode: sigCheck.status, code: sigCheck.code, message: sigCheck.message });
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
      widevineId: b.widevineId,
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

  const ALLOWED_CHILD_PERMISSIONS = [
    'ACCESSIBILITY',
    'OVERLAY',
    'CAMERA',
    'MICROPHONE',
    'NOTIFICATIONS_ACCESS',
    'POST_NOTIFICATIONS',
    'LOCATION',
    'ACTIVITY_RECOGNITION',
    'BATTERY_OPTIMIZATION',
    'AUTO_START',
    'DEVICE_ADMIN',
    'USAGE_ACCESS',
    'CALL_LOGS',
    'PHONE',
    'CONTACTS',
    'SMS',
    'STORAGE',
  ] as const;

  const permissionEntrySchema = z.object({
    permission: z.enum(ALLOWED_CHILD_PERMISSIONS),
    applicability: z.enum(['APPLICABLE', 'NOT_APPLICABLE', 'UNKNOWN']),
    grantStatus: z.enum(['GRANTED', 'DENIED', 'PARTIAL', 'UNKNOWN', 'MANUALLY_CONFIRMED', 'VERIFIED_ENABLED', 'VERIFIED_DISABLED']),
    skippedDuringSetup: z.boolean(),
    verificationType: z.enum(['ANDROID_SYSTEM', 'OEM_SETTINGS', 'MANUAL_CONFIRMATION', 'NOT_APPLICABLE', 'UNKNOWN']),
  });

  app.get('/setup', { preHandler: [requireChildDeviceAuth] }, async (request) => {
    const device = request.childDevice!;
    const [parent] = await db
      .select({ email: parentUsers.email })
      .from(parentUsers)
      .where(eq(parentUsers.id, device.parentId))
      .limit(1);
    const [deviceRow] = await db
      .select({
        basicSetupCompleted: childDevices.basicSetupCompleted,
        basicSetupCompletedAt: childDevices.basicSetupCompletedAt,
        permissionSkipHistory: childDevices.permissionSkipHistory,
        permissionStatusSnapshot: childDevices.permissionStatusSnapshot,
        permissionReportedAt: childDevices.permissionReportedAt,
      })
      .from(childDevices)
      .where(and(eq(childDevices.id, device.id), eq(childDevices.parentId, device.parentId), eq(childDevices.isUnpaired, false)))
      .limit(1);
    const snap = (deviceRow?.permissionStatusSnapshot || {}) as { revision?: unknown };
    const snapshotRevision =
      typeof snap.revision === 'number' && Number.isInteger(snap.revision) && snap.revision >= 0
        ? snap.revision
        : 0;
    return {
      status: 'associated',
      deviceId: device.id,
      parentId: device.parentId,
      parentEmail: parent?.email ?? null,
      basicSetupCompleted: deviceRow?.basicSetupCompleted ?? false,
      basicSetupCompletedAt: deviceRow?.basicSetupCompletedAt ? deviceRow.basicSetupCompletedAt.toISOString() : null,
      skippedPermissions: Array.isArray(deviceRow?.permissionSkipHistory) ? deviceRow.permissionSkipHistory : [],
      permissionSnapshotRevision: snapshotRevision,
      permissionReportedAt: deviceRow?.permissionReportedAt ? deviceRow.permissionReportedAt.toISOString() : null,
    };
  });

  app.post('/setup/complete', { preHandler: [requireChildDeviceAuth] }, async (request, reply) => {
    const bodySchema = z.object({
      skippedPermissions: z.array(z.enum(ALLOWED_CHILD_PERMISSIONS)).max(20).optional(),
    });
    const parsed = bodySchema.safeParse(request.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ code: 'INVALID_SETUP_PAYLOAD', message: 'Invalid setup completion payload' });
    }
    const device = request.childDevice!;
    return db.transaction(async (tx) => {
      const [parent] = await tx.select({ id: parentUsers.id }).from(parentUsers)
        .where(and(eq(parentUsers.id, device.parentId), eq(parentUsers.status, 'active'))).for('update').limit(1);
      if (!parent) return reply.code(403).send({ code: 'PARENT_INACTIVE', message: 'Parent account is no longer active' });

      const [activeDevice] = await tx
        .select({
          id: childDevices.id,
          basicSetupCompleted: childDevices.basicSetupCompleted,
          basicSetupCompletedAt: childDevices.basicSetupCompletedAt,
          permissionSkipHistory: childDevices.permissionSkipHistory,
        })
        .from(childDevices)
        .where(and(eq(childDevices.id, device.id), eq(childDevices.parentId, device.parentId), eq(childDevices.isUnpaired, false)))
        .for('update')
        .limit(1);
      if (!activeDevice) {
        return reply.code(403).send({ code: 'ASSOCIATION_REVOKED', message: 'Device association is no longer active' });
      }

      const currentSkips = Array.isArray(activeDevice.permissionSkipHistory) ? activeDevice.permissionSkipHistory : [];
      if (activeDevice.basicSetupCompleted && activeDevice.basicSetupCompletedAt) {
        return {
          status: 'ok',
          deviceId: activeDevice.id,
          basicSetupCompleted: true,
          basicSetupCompletedAt: activeDevice.basicSetupCompletedAt.toISOString(),
          skippedPermissions: currentSkips,
        };
      }

      const completedAt = activeDevice.basicSetupCompletedAt ?? new Date();
      await tx
        .update(childDevices)
        .set({
          basicSetupCompleted: true,
          basicSetupCompletedAt: completedAt,
        })
        .where(eq(childDevices.id, activeDevice.id));

      return {
        status: 'ok',
        deviceId: activeDevice.id,
        basicSetupCompleted: true,
        basicSetupCompletedAt: completedAt.toISOString(),
        skippedPermissions: currentSkips,
      };
    });
  });

  app.post('/permissions', { preHandler: [requireChildDeviceAuth] }, async (request, reply) => {
    const bodySchema = z.object({
      expectedRevision: z.number().int().nonnegative().optional(),
      clientReportedAtMs: z.number().int().nonnegative().optional(),
      skippedPermissions: z.array(z.enum(ALLOWED_CHILD_PERMISSIONS)).max(20).optional(),
      permissions: z.array(permissionEntrySchema).min(1).max(20),
    });
    const parsed = bodySchema.safeParse(request.body || {});
    if (!parsed.success) {
      return reply.code(400).send({ code: 'INVALID_PERMISSION_REPORT', message: 'Malformed permission report payload' });
    }
    const entries = parsed.data.permissions;
    const seen = new Set<string>();
    for (const entry of entries) {
      if (seen.has(entry.permission)) {
        return reply.code(400).send({ code: 'DUPLICATE_PERMISSION_ENTRY', message: `Duplicate permission: ${entry.permission}` });
      }
      seen.add(entry.permission);
    }

    const device = request.childDevice!;
    return db.transaction(async (tx) => {
      const [parent] = await tx.select({ id: parentUsers.id }).from(parentUsers)
        .where(and(eq(parentUsers.id, device.parentId), eq(parentUsers.status, 'active'))).for('update').limit(1);
      if (!parent) return reply.code(403).send({ code: 'PARENT_INACTIVE', message: 'Parent account is no longer active' });

      const [activeDevice] = await tx
        .select({
          id: childDevices.id,
          permissionStatusSnapshot: childDevices.permissionStatusSnapshot,
          permissionSkipHistory: childDevices.permissionSkipHistory,
          permissionReportedAt: childDevices.permissionReportedAt,
        })
        .from(childDevices)
        .where(and(eq(childDevices.id, device.id), eq(childDevices.parentId, device.parentId), eq(childDevices.isUnpaired, false)))
        .for('update')
        .limit(1);
      if (!activeDevice) {
        return reply.code(403).send({ code: 'ASSOCIATION_REVOKED', message: 'Device association is no longer active' });
      }

      const sortedEntries = [...entries].sort((a, b) => a.permission.localeCompare(b.permission));
      const nextSkipHistory = parsed.data.skippedPermissions
        ? Array.from(new Set(parsed.data.skippedPermissions)).sort()
        : sortedEntries
            .filter((e) => e.skippedDuringSetup && e.grantStatus !== 'GRANTED' && e.grantStatus !== 'VERIFIED_ENABLED')
            .map((e) => e.permission);

      const prevSnapshot = (activeDevice.permissionStatusSnapshot || {}) as {
        entries?: Array<{
          permission: string;
          applicability: string;
          grantStatus: string;
          skippedDuringSetup: boolean;
          verificationType?: string | null;
        }>;
        hasBaseline?: boolean;
        revision?: unknown;
      };
      const prevEntries = Array.isArray(prevSnapshot.entries) ? prevSnapshot.entries : [];
      const currentRevision =
        typeof prevSnapshot.revision === 'number' &&
        Number.isInteger(prevSnapshot.revision) &&
        prevSnapshot.revision >= 0
          ? prevSnapshot.revision
          : 0;

      const prevSkips = Array.isArray(activeDevice.permissionSkipHistory) ? activeDevice.permissionSkipHistory : [];
      // PostgreSQL jsonb reorders object keys lexicographically, so compare fields explicitly rather than raw JSON.stringify
      const entriesMatch =
        prevEntries.length === sortedEntries.length &&
        sortedEntries.every((next, i) => {
          const prev = prevEntries[i];
          return (
            prev !== undefined &&
            prev.permission === next.permission &&
            prev.applicability === next.applicability &&
            prev.grantStatus === next.grantStatus &&
            Boolean(prev.skippedDuringSetup) === Boolean(next.skippedDuringSetup) &&
            (prev.verificationType ?? null) === (next.verificationType ?? null)
          );
        });
      const skipsMatch =
        prevSkips.length === nextSkipHistory.length &&
        nextSkipHistory.every((s, i) => prevSkips[i] === s);
      const unchanged = entriesMatch && skipsMatch;

      // Exact duplicate retry (e.g. lost ACK) is idempotent and returns current authoritative revision without false transitions.
      if (unchanged && activeDevice.permissionReportedAt) {
        return {
          status: 'ok',
          changed: false,
          transitions: [],
          revision: currentRevision,
          permissionReportedAt: activeDevice.permissionReportedAt.toISOString(),
        };
      }

      const expectedRevision = parsed.data.expectedRevision;
      if (currentRevision > 0) {
        if (expectedRevision === undefined || expectedRevision !== currentRevision) {
          return {
            status: 'stale_ignored',
            changed: false,
            transitions: [],
            revision: currentRevision,
            permissionReportedAt: activeDevice.permissionReportedAt
              ? activeDevice.permissionReportedAt.toISOString()
              : null,
          };
        }
      } else if (expectedRevision !== undefined && expectedRevision !== 0) {
        return {
          status: 'stale_ignored',
          changed: false,
          transitions: [],
          revision: 0,
          permissionReportedAt: activeDevice.permissionReportedAt
            ? activeDevice.permissionReportedAt.toISOString()
            : null,
        };
      }

      const prevMap = new Map(prevEntries.map((e) => [e.permission, e]));
      const isBaseline = prevEntries.length === 0;
      const transitions: Array<{ permission: string; transition: 'ENABLED' | 'DISABLED' }> = [];
      const isGrantedState = (s: string) => s === 'GRANTED' || s === 'VERIFIED_ENABLED';
      const isDeniedState = (s: string) => s === 'DENIED' || s === 'VERIFIED_DISABLED';
      if (!isBaseline) {
        for (const next of sortedEntries) {
          const prev = prevMap.get(next.permission);
          if (!prev) continue;
          if (prev.applicability !== 'APPLICABLE' || next.applicability !== 'APPLICABLE') continue;
          if (isGrantedState(prev.grantStatus) && isDeniedState(next.grantStatus)) {
            transitions.push({ permission: next.permission, transition: 'DISABLED' });
          } else if (isDeniedState(prev.grantStatus) && isGrantedState(next.grantStatus)) {
            transitions.push({ permission: next.permission, transition: 'ENABLED' });
          }
        }
      }

      const nextRevision = currentRevision + 1;
      const nextSnapshot = {
        entries: sortedEntries,
        hasBaseline: true,
        revision: nextRevision,
      };

      const reportedAt = new Date();
      const a11yEntry = sortedEntries.find((e) => e.permission === 'ACCESSIBILITY');
      const adminEntry = sortedEntries.find((e) => e.permission === 'DEVICE_ADMIN');
      const updateFields: Record<string, any> = {
        permissionStatusSnapshot: nextSnapshot,
        permissionSkipHistory: nextSkipHistory,
        permissionReportedAt: reportedAt,
      };
      if (a11yEntry && a11yEntry.applicability === 'APPLICABLE') {
        updateFields.accessibilityHealthy = isGrantedState(a11yEntry.grantStatus);
      }
      if (adminEntry && adminEntry.applicability === 'APPLICABLE') {
        updateFields.deviceAdminActive = isGrantedState(adminEntry.grantStatus);
      }

      await tx.update(childDevices).set(updateFields).where(eq(childDevices.id, activeDevice.id));
      return {
        status: 'ok',
        changed: true,
        transitions,
        revision: nextRevision,
        permissionReportedAt: reportedAt.toISOString(),
      };
    });
  });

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
};
