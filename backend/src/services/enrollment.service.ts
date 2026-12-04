import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import jwt from 'jsonwebtoken';

export const pairingEventBus = new EventEmitter();
pairingEventBus.setMaxListeners(200);
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index';
import { childDevices, childDeviceTokens, consents, pairingSessions, parentUsers, PairingSession } from '../db/schema/parental-control';
import { env } from '../config/env';
import { sha256 } from '../utils/crypto-vault';

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const consentType = 'parental_supervision';
export const policyVersion = 'v1.0';
export const consentFor = (parentId: string) => and(
  eq(consents.subjectType, 'parent'),
  eq(consents.parentId, parentId),
  eq(consents.policyVersion, policyVersion),
  eq(consents.consentType, consentType)
);

export function rejectEnrollment(statusCode: number, message: string, errorCode?: string): never {
  throw Object.assign(new Error(message), { statusCode, ...(errorCode ? { errorCode } : {}) });
}

function unwrapTx<T>(res: T | { __reject: { statusCode: number; message: string; errorCode?: string } }): T {
  if (res && typeof res === 'object' && '__reject' in res) {
    const r = (res as { __reject: { statusCode: number; message: string; errorCode?: string } }).__reject;
    rejectEnrollment(r.statusCode, r.message, r.errorCode);
  }
  return res as T;
}

export const enrollmentInput = z.object({
  installationId: z.string().uuid(),
  requestId: z.string().uuid(),
  policyVersion: z.literal(policyVersion),
  consentedAt: z.string().datetime({ offset: true }).refine(s => Date.parse(s) <= Date.now() + 300000, 'Invalid consent time'),
  deviceModel: z.string().trim().min(1).max(255),
});
export const bindingCode = z.string().regex(/^[0-9]{9}$/);
export const deliveryWindow = 24 * 60 * 60 * 1000;
export const childTokenTtlMs = 365 * 24 * 60 * 60 * 1000;

export interface DeviceDetailsInput {
  brand?: string;
  model?: string;
  manufacturer?: string;
  mac?: string;
  osVersion?: string;
  appVersion?: string;
  mdmType?: string;
  channel?: string;
  countryCode?: string;
  widevineId?: string;
}

function cleanOpt(val?: string | null): string | undefined {
  const trimmed = val?.trim();
  return trimmed ? trimmed : undefined;
}

function deviceDetailsPatch(details?: DeviceDetailsInput) {
  if (!details) return {};
  const deviceBrand = cleanOpt(details.brand);
  const manufacturer = cleanOpt(details.manufacturer);
  const macAddress = cleanOpt(details.mac);
  const osVersion = cleanOpt(details.osVersion);
  const appVersion = cleanOpt(details.appVersion);
  const mdmType = cleanOpt(details.mdmType);
  const channel = cleanOpt(details.channel);
  const countryCode = cleanOpt(details.countryCode);
  const widevineId = cleanOpt(details.widevineId);
  return {
    ...(deviceBrand !== undefined ? { deviceBrand } : {}),
    ...(manufacturer !== undefined ? { manufacturer } : {}),
    ...(macAddress !== undefined ? { macAddress } : {}),
    ...(osVersion !== undefined ? { osVersion } : {}),
    ...(appVersion !== undefined ? { appVersion } : {}),
    ...(mdmType !== undefined ? { mdmType } : {}),
    ...(channel !== undefined ? { channel } : {}),
    ...(countryCode !== undefined ? { countryCode } : {}),
    ...(widevineId !== undefined ? { widevineId } : {}),
  };
}

export function isDeliveryExpired(s: PairingSession, now = Date.now()): boolean {
  if (s.acknowledgedAt) return false;
  if (s.status === 'pending') return now - s.createdAt.getTime() > deliveryWindow;
  if (s.status === 'paired' || s.status === 'connecting') {
    return now - (s.claimedAt ?? s.createdAt).getTime() > deliveryWindow;
  }
  return false;
}

export async function authorizedParent(tx: Tx, parentId: string) {
  const [record] = await tx.select({email:parentUsers.email}).from(parentUsers)
    .innerJoin(consents, consentFor(parentId))
    .where(and(eq(parentUsers.id, parentId), eq(parentUsers.status, 'active'))).limit(1);
  if (!record) rejectEnrollment(403, 'Current guardian authorization required', 'GUARDIAN_AUTHORIZATION_REQUIRED');
  return record.email;
}

function maskEmail(email: string) {
  const at = email.lastIndexOf('@');
  return email.slice(0, Math.min(2, at)) + '***' + email.slice(at);
}

export function enrollmentStatus(s: PairingSession, parent = false) {
  if (s.status === 'paired') {
    if (isDeliveryExpired(s)) return 'expired';
    return parent && !s.acknowledgedAt ? 'finalizing' : 'paired';
  }
  if (s.status === 'connecting') return 'connecting';
  if (s.status !== 'pending') return s.status;
  return 'waiting_for_child';
}

export async function retireExpiredUnacknowledgedSession(
  tx: Tx,
  s: PairingSession,
  reason = 'enrollment_expired'
): Promise<PairingSession> {
  const [current] = await tx.select().from(pairingSessions)
    .where(eq(pairingSessions.id, s.id)).for('update').limit(1);
  if (!current || current.acknowledgedAt || !['pending', 'paired', 'connecting'].includes(current.status)
    || current.childDeviceId !== s.childDeviceId || current.parentId !== s.parentId) return s;
  const now = new Date();
  const [updated] = await tx
    .update(pairingSessions)
    .set({ status: reason === 'enrollment_expired' ? 'expired' : 'canceled', qrClaimHash: null })
    .where(
      and(
        eq(pairingSessions.id, s.id),
        inArray(pairingSessions.status, ['pending', 'paired', 'connecting']),
        isNull(pairingSessions.acknowledgedAt)
      )
    )
    .returning();
  if (s.childDeviceId) {
    const [device] = await tx
      .select({ bindingCompletedAt: childDevices.bindingCompletedAt, parentId: childDevices.parentId })
      .from(childDevices)
      .where(eq(childDevices.id, s.childDeviceId))
      .for('update').limit(1);

    // No state or token cleanup is allowed unless this exact unfinished session was retired.
    if (updated && device && current.parentId === device.parentId && device.bindingCompletedAt === null) {
      const [otherUnfinished] = await tx.select({ id: pairingSessions.id }).from(pairingSessions)
        .where(and(
          eq(pairingSessions.childDeviceId, s.childDeviceId),
          inArray(pairingSessions.status, ['paired', 'connecting']),
          isNull(pairingSessions.acknowledgedAt),
          sql`${pairingSessions.id} <> ${s.id}`,
        )).limit(1);
      if (otherUnfinished) return updated;

      const [unpaired] = await tx
        .update(childDevices)
        .set({ isUnpaired: true, unpairedAt: now })
        .where(
          and(
            eq(childDevices.id, s.childDeviceId),
            eq(childDevices.isUnpaired, false),
            isNull(childDevices.bindingCompletedAt)
          )
        ).returning({ id: childDevices.id });
      if (unpaired) await tx
        .update(childDeviceTokens)
        .set({ isRevoked: true, revokedAt: now, revocationReason: reason })
        .where(and(
          eq(childDeviceTokens.deviceId, s.childDeviceId),
          or(
            eq(childDeviceTokens.pairingSessionId, s.id),
            isNull(childDeviceTokens.pairingSessionId)
          ),
          ...(s.parentId ? [eq(childDeviceTokens.parentId, s.parentId)] : []),
          eq(childDeviceTokens.isRevoked, false),
        ));
    }
  }
  return updated ?? s;
}

export async function issueSession(tx: Tx, parentId: string | null, deviceModel?: string) {
  const [session] = await tx.insert(pairingSessions).values({
    parentId,
    deviceModel,
    status: 'pending',
  }).returning();
  if (session) return session;
  return rejectEnrollment(503, 'Failed to create enrollment context', 'ENROLLMENT_UNAVAILABLE');
}

export async function ackChildWithDeviceAuth(deviceId: string, parentId: string, sessionId: string) {
  let emittedSessionId: string | null = null;
  const res = await db.transaction(async tx => {
    const [activeParent] = await tx.select({ id: parentUsers.id, status: parentUsers.status })
      .from(parentUsers).where(eq(parentUsers.id, parentId)).for('update').limit(1);
    if (!activeParent || activeParent.status !== 'active') {
      return { __reject: { statusCode: 403, message: 'Guardian account is inactive', errorCode: 'GUARDIAN_INACTIVE' } };
    }
    const [s] = await tx
      .select()
      .from(pairingSessions)
      .where(and(eq(pairingSessions.id, sessionId), eq(pairingSessions.childDeviceId, deviceId), eq(pairingSessions.parentId, parentId)))
      .for('update');
    if (!s) return { __reject: { statusCode: 404, message: 'Receipt unavailable', errorCode: 'ENROLLMENT_INVALID_SESSION' } };
    if (isDeliveryExpired(s)) {
      await retireExpiredUnacknowledgedSession(tx, s);
      return { __reject: { statusCode: 410, message: 'Enrollment delivery window expired', errorCode: 'ENROLLMENT_DELIVERY_EXPIRED' } };
    }
    if (!s.acknowledgedAt) {
      const [newerSession] = await tx.select({ id: pairingSessions.id }).from(pairingSessions)
        .where(and(
          eq(pairingSessions.childDeviceId, deviceId),
          ne(pairingSessions.id, s.id),
          inArray(pairingSessions.status, ['paired', 'connecting']),
          isNull(pairingSessions.acknowledgedAt),
          // Compare against PostgreSQL's stored timestamp directly. A JS Date truncates
          // PostgreSQL microseconds to milliseconds and can make this row look newer than itself.
          sql`${pairingSessions.createdAt} > (
            SELECT candidate.created_at FROM public.pairing_sessions AS candidate WHERE candidate.id = ${s.id}
          )`,
        )).limit(1);
      if (newerSession) {
        return { __reject: { statusCode: 409, message: 'A newer enrollment session is active', errorCode: 'ENROLLMENT_STALE_SESSION' } };
      }
    }
    if (s.status !== 'paired' && s.status !== 'connecting') {
      return { __reject: { statusCode: 409, message: 'Enrollment unavailable', errorCode: 'ENROLLMENT_UNAVAILABLE' } };
    }
    if (!s.acknowledgedAt) {
      const [device] = await tx.select({
        id: childDevices.id,
        parentId: childDevices.parentId,
        isUnpaired: childDevices.isUnpaired,
        bindingCompletedAt: childDevices.bindingCompletedAt,
      }).from(childDevices).where(eq(childDevices.id, deviceId)).for('update').limit(1);
      if (!device || device.parentId !== parentId || device.isUnpaired || device.bindingCompletedAt !== null) {
        return { __reject: { statusCode: 409, message: 'Device association changed before receipt confirmation', errorCode: 'ENROLLMENT_STALE_ASSOCIATION' } };
      }
      const ackNow = new Date();
      const [completedDevice] = await tx
        .update(childDevices)
        .set({ bindingCompletedAt: ackNow })
        .where(and(eq(childDevices.id, deviceId), eq(childDevices.parentId, parentId), eq(childDevices.isUnpaired, false), isNull(childDevices.bindingCompletedAt)))
        .returning({ id: childDevices.id });
      if (!completedDevice) return { __reject: { statusCode: 409, message: 'Device association changed before receipt confirmation', errorCode: 'ENROLLMENT_STALE_ASSOCIATION' } };
      const [acknowledgedSession] = await tx.update(pairingSessions)
        .set({ status: 'paired', acknowledgedAt: ackNow, qrClaimHash: null })
        .where(and(eq(pairingSessions.id, s.id), isNull(pairingSessions.acknowledgedAt), inArray(pairingSessions.status, ['paired', 'connecting'])))
        .returning({ id: pairingSessions.id });
      if (!acknowledgedSession) throw new Error('Enrollment ACK lost its locked session row');
      emittedSessionId = s.id;
    }
    return { status: 'acknowledged', deviceId, parentId };
  });
  const unwrapped = unwrapTx(res);
  if (emittedSessionId) {
    pairingEventBus.emit(`paired:${emittedSessionId}`, { deviceId, childName: 'Child Device' });
  }
  return unwrapped;
}

async function reconnectBoundChildDevice(params: {
  sn: string;
  installationId?: string;
} & DeviceDetailsInput) {
  const cleanSn = params.sn.trim();
  if (!cleanSn) rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');

  return db.transaction(async (tx) => {
    const [device] = await tx
      .select({
        id: childDevices.id,
        parentId: childDevices.parentId,
        childName: childDevices.childName,
        deviceModel: childDevices.deviceModel,
        isUnpaired: childDevices.isUnpaired,
        bindingCompletedAt: childDevices.bindingCompletedAt,
      })
      .from(childDevices)
      .where(matchDeviceIdentifierCondition(cleanSn, params.installationId, params.widevineId))
      .orderBy(desc(childDevices.pairedAt), desc(childDevices.lastSeenAt))
      .limit(1);

    if (!device) {
      return { restored: false, state: 'new_device' as const, isGuardBind: false, deviceId: null, parentId: null, childName: null, deviceToken: null, refreshToken: null };
    }
    if (device.isUnpaired) {
      return { restored: false, state: 'unbound' as const, isGuardBind: false, deviceId: null, parentId: null, childName: null, deviceToken: null, refreshToken: null };
    }

    const [parent] = await tx
      .select({ id: parentUsers.id, status: parentUsers.status })
      .from(parentUsers)
      .where(eq(parentUsers.id, device.parentId))
      .for('update')
      .limit(1);

    if (!parent || parent.status !== 'active') {
      return { restored: false, state: 'parent_inactive' as const, isGuardBind: false, deviceId: null, parentId: null, childName: null, deviceToken: null, refreshToken: null };
    }

    if (device.bindingCompletedAt === null) {
      return { restored: false, state: 'pairing_incomplete' as const, isGuardBind: false, deviceId: null, parentId: null, childName: null, deviceToken: null, refreshToken: null };
    }

    const [lockedDevice] = await tx
      .select({
        id: childDevices.id,
        parentId: childDevices.parentId,
        childName: childDevices.childName,
        isUnpaired: childDevices.isUnpaired,
        bindingCompletedAt: childDevices.bindingCompletedAt,
      })
      .from(childDevices)
      .where(eq(childDevices.id, device.id))
      .for('update')
      .limit(1);

    if (!lockedDevice || lockedDevice.isUnpaired || lockedDevice.bindingCompletedAt === null) {
      return { restored: false, state: 'unbound' as const, isGuardBind: false, deviceId: null, parentId: null, childName: null, deviceToken: null, refreshToken: null };
    }

    const now = new Date();
    const model = cleanOpt(params.model);
    await tx
      .update(childDevices)
      .set({
        lastSeenAt: now,
        ...(model ? { deviceModel: model } : {}),
        ...deviceDetailsPatch(params),
      })
      .where(eq(childDevices.id, lockedDevice.id));

    const jti = crypto.randomUUID();
    const deviceToken = jwt.sign(
      { deviceId: lockedDevice.id, parentId: lockedDevice.parentId, role: 'child', jti, iat: Math.floor(now.getTime() / 1000) },
      env.JWT_ACCESS_SECRET,
      { expiresIn: '1h' }
    );
    const refreshToken = crypto.randomBytes(32).toString('hex');
    const newExpiresAt = new Date(now.getTime() + childTokenTtlMs);

    const [existingToken] = await tx
      .select({ id: childDeviceTokens.id })
      .from(childDeviceTokens)
      .where(and(eq(childDeviceTokens.deviceId, lockedDevice.id), eq(childDeviceTokens.isRevoked, false)))
      .orderBy(desc(childDeviceTokens.updatedAt))
      .limit(1);

    if (existingToken) {
      await tx
        .update(childDeviceTokens)
        .set({
          pairingSessionId: null,
          currentJti: jti,
          refreshTokenHash: sha256(refreshToken),
          isRevoked: false,
          revokedAt: null,
          revocationReason: null,
          expiresAt: newExpiresAt,
          updatedAt: now,
        })
        .where(eq(childDeviceTokens.id, existingToken.id));
    } else {
      await tx.insert(childDeviceTokens).values({
        deviceId: lockedDevice.id,
        parentId: lockedDevice.parentId,
        pairingSessionId: null,
        currentJti: jti,
        refreshTokenHash: sha256(refreshToken),
        createdAt: now,
        expiresAt: newExpiresAt,
      });
    }

    return {
      restored: true,
      state: 'connected' as const,
      isGuardBind: true,
      deviceId: lockedDevice.id,
      parentId: lockedDevice.parentId,
      childName: lockedDevice.childName,
      deviceToken,
      refreshToken,
    };
  });
}

export async function restoreBinding(
  hardwareId: string,
  deviceBrand?: string,
  deviceModel?: string,
  installationId?: string,
  extra?: Omit<DeviceDetailsInput, 'brand' | 'model'>,
) {
  const res = await reconnectBoundChildDevice({
    sn: hardwareId,
    brand: deviceBrand,
    model: deviceModel,
    installationId,
    ...extra,
  });
  if (res.state !== 'connected') {
    return { restored: false, state: res.state };
  }
  return {
    restored: true,
    state: 'connected',
    IsGuardBind: true,
    deviceId: res.deviceId,
    parentId: res.parentId,
    childName: res.childName,
    deviceToken: res.deviceToken,
    refreshToken: res.refreshToken,
  };
}

export async function getOrCreatePermanentBindCode(parentId: string): Promise<{ code: string; sessionId: string }> {
  return db.transaction(async tx => {
    const [parent] = await tx
      .select()
      .from(parentUsers)
      .where(and(eq(parentUsers.id, parentId), eq(parentUsers.status, 'active')))
      .for('update')
      .limit(1);
    if (!parent) rejectEnrollment(404, 'Guardian account not found', 'GUARDIAN_NOT_FOUND');
    await authorizedParent(tx, parentId);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'parent-enrollment:' + parentId}, 0))`);

    let bindingCode = parent.bindingCode;
    if (!bindingCode) {
      for (let i = 0; i < 10; i++) {
        const candidate = crypto.randomInt(100000000, 1000000000).toString();
        const [duplicate] = await tx
          .select({ id: parentUsers.id })
          .from(parentUsers)
          .where(eq(parentUsers.bindingCode, candidate))
          .limit(1);
        if (!duplicate) {
          bindingCode = candidate;
          await tx.update(parentUsers).set({ bindingCode }).where(eq(parentUsers.id, parentId));
          break;
        }
      }
      if (!bindingCode) rejectEnrollment(503, 'Failed to allocate permanent binding code', 'CODE_ALLOCATION_FAILED');
    }

    // Look for an existing valid UNFINISHED active session (pending or connecting) for this parent
    const [existingActive] = await tx
      .select()
      .from(pairingSessions)
      .where(
        and(
          eq(pairingSessions.parentId, parentId),
          inArray(pairingSessions.status, ['pending', 'connecting'])
        )
      )
      .orderBy(desc(pairingSessions.createdAt))
      .limit(1);

    if (existingActive) {
      if (isDeliveryExpired(existingActive)) {
        await retireExpiredUnacknowledgedSession(tx, existingActive);
      } else {
        return { code: bindingCode, sessionId: existingActive.id };
      }
    }

    // Allocate a new reusable pending session
    const [inserted] = await tx
      .insert(pairingSessions)
      .values({
        parentId,
        status: 'pending',
      })
      .returning();

    if (!inserted) {
      return rejectEnrollment(503, 'Failed to allocate pairing session', 'SESSION_ALLOCATION_FAILED');
    }
    return { code: bindingCode, sessionId: inserted.id };
  });
}

export function javaNameUUIDFromBytes(input: string | Buffer): string {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  const md5 = crypto.createHash('md5').update(bytes).digest();
  md5[6] = ((md5[6] ?? 0) & 0x0f) | 0x30; // RFC 4122 version 3
  md5[8] = ((md5[8] ?? 0) & 0x3f) | 0x80; // RFC 4122 IETF variant
  const hex = md5.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function getDeterministicInstallationId(sn: string): string {
  const input = sn.startsWith('AnID') ? sn : (sn.length === 16 ? `AnID${sn}` : sn);
  return javaNameUUIDFromBytes(input);
}

export function matchDeviceIdentifierCondition(cleanSn: string, installationId?: string, widevineId?: string) {
  const deterministicId = getDeterministicInstallationId(cleanSn);
  const targetId = installationId || (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanSn) ? cleanSn : deterministicId);
  const legacyRawMd5 = crypto.createHash('md5').update(cleanSn.startsWith('AnID') ? cleanSn : `AnID${cleanSn}`).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const rawAndroidId = cleanSn.startsWith('AnID') ? cleanSn.replace(/^AnID/, '') : cleanSn;
  const prefixedAndroidId = cleanSn.startsWith('AnID') ? cleanSn : `AnID${cleanSn}`;
  const cleanWidevine = cleanOpt(widevineId);

  return or(
    eq(childDevices.installationId, targetId),
    eq(childDevices.installationId, deterministicId),
    eq(childDevices.installationId, legacyRawMd5),
    eq(childDevices.androidDeviceId, cleanSn),
    eq(childDevices.androidDeviceId, rawAndroidId),
    eq(childDevices.androidDeviceId, prefixedAndroidId),
    ...(cleanWidevine ? [eq(childDevices.widevineId, cleanWidevine)] : [])
  );
}

export async function bindDeviceByHardware(params: {
  sn: string;
  brand?: string;
  model?: string;
  mac?: string;
  guardUserId: string;
  claimToken?: string;
}) {
  const { sn, brand, model, guardUserId, claimToken } = params;
  if (!sn || !sn.trim()) rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');
  if (!guardUserId || !guardUserId.trim()) rejectEnrollment(400, 'Valid GuardUserId is required', 'INVALID_GUARD_USER_ID');

  const cleanSn = sn.trim();
  const cleanClaimToken = claimToken?.trim();
  const claimHash = cleanClaimToken && cleanClaimToken.length >= 16 ? sha256(cleanClaimToken) : null;
  const installationId = getDeterministicInstallationId(cleanSn);

  const txResult = await db.transaction(async tx => {
    const [parent] = await tx
      .select()
      .from(parentUsers)
      .where(and(eq(parentUsers.id, guardUserId), eq(parentUsers.status, 'active')))
      .for('update')
      .limit(1);

    if (!parent) rejectEnrollment(404, 'Guardian account not found', 'GUARDIAN_NOT_FOUND');
    await authorizedParent(tx, guardUserId);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'parent-enrollment:' + guardUserId}, 0))`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'child-installation:' + installationId}, 0))`);

    const [existingSnapshot] = await tx
      .select()
      .from(childDevices)
      .where(matchDeviceIdentifierCondition(cleanSn, installationId))
      .limit(1);

    if (existingSnapshot && !existingSnapshot.isUnpaired && existingSnapshot.parentId !== parent.id) {
      rejectEnrollment(409, 'Device is already bound to another parent account', 'DEVICE_ALREADY_BOUND');
    }
    if (existingSnapshot && existingSnapshot.parentId === parent.id && !existingSnapshot.isUnpaired && existingSnapshot.bindingCompletedAt !== null) {
      return {
        code: 200,
        message: 'Device already connected',
        data: { isBound: true, isAlreadyBound: true, alreadyConnected: true, deviceId: existingSnapshot.id, sessionId: null, parentId: parent.id },
      };
    }

    const now = new Date();
    let deviceId: string;

    // Check active session conflict before mutating database or issuing credentials
    let [activeSession] = await tx
      .select()
      .from(pairingSessions)
      .where(and(eq(pairingSessions.parentId, parent.id), inArray(pairingSessions.status, ['pending', 'connecting'])))
      .orderBy(desc(pairingSessions.createdAt))
      .for('update')
      .limit(1);

    if (activeSession && isDeliveryExpired(activeSession)) {
      await retireExpiredUnacknowledgedSession(tx, activeSession);
      activeSession = undefined as any;
    }

    // Session rows are always locked before a device row. Re-read after the wait so a
    // concurrent unpair or enrollment cannot leave this transaction acting on stale state.
    const [existingDevice] = await tx
      .select()
      .from(childDevices)
      .where(matchDeviceIdentifierCondition(cleanSn, installationId))
      .for('update')
      .limit(1);
    if (existingDevice && !existingDevice.isUnpaired && existingDevice.parentId !== parent.id) {
      rejectEnrollment(409, 'Device is already bound to another parent account', 'DEVICE_ALREADY_BOUND');
    }
    if (existingDevice && existingDevice.parentId === parent.id && !existingDevice.isUnpaired && existingDevice.bindingCompletedAt !== null) {
      return {
        code: 200,
        message: 'Device already connected',
        data: { isBound: true, isAlreadyBound: true, alreadyConnected: true, deviceId: existingDevice.id, sessionId: null, parentId: parent.id },
      };
    }

    if (activeSession && activeSession.status === 'connecting') {
      const sessionInstId = activeSession.installationId;
      const sessionChildId = activeSession.childDeviceId;
      const isDifferentDevice =
        (sessionInstId && sessionInstId !== installationId) ||
        (sessionChildId && existingDevice && sessionChildId !== existingDevice.id);

      if (isDifferentDevice) {
        rejectEnrollment(409, 'Another child device is currently connecting with this guardian', 'PAIRING_SESSION_CONFLICT');
      }
    }

    if (activeSession?.status === 'connecting' && existingDevice &&
        activeSession.childDeviceId === existingDevice.id) {
      if (activeSession.qrClaimHash === claimHash && !isDeliveryExpired(activeSession)) {
        return {
          code: 200, message: 'success',
          data: { isBound: true, deviceId: existingDevice.id, sessionId: activeSession.id, parentId: parent.id },
        };
      }
      const [delivered] = await tx.select({ id: childDeviceTokens.id }).from(childDeviceTokens)
        .where(eq(childDeviceTokens.pairingSessionId, activeSession.id)).limit(1);
      if (delivered) rejectEnrollment(409, 'Enrollment credentials were already delivered', 'ENROLLMENT_ALREADY_CLAIMED');
    }

    if (existingDevice) {
      deviceId = existingDevice.id;
      const isDifferentParent = existingDevice.parentId !== parent.id;
      await tx
        .update(childDevices)
        .set({
          parentId: parent.id,
          isUnpaired: false,
          unpairedAt: null,
          bindingCompletedAt: null,
          setupStep: 2,
          deviceModel: model || existingDevice.deviceModel || 'Android Device',
          androidDeviceId: cleanSn,
          installationId,
          lastSeenAt: now,
          ...deviceDetailsPatch(params),
          // Reset family-specific private profile if changing to a different parent
          ...(isDifferentParent ? {
            childName: (brand ? `${brand} ` : '') + (model || 'Child Device'),
            age: null,
            gender: 'unspecified',
            childAvatarId: 1,
            isLocked: false,
          } : {}),
        })
        .where(eq(childDevices.id, existingDevice.id));
      if (isDifferentParent) {
        await tx.delete(consents).where(and(eq(consents.subjectType, 'child_device'), eq(consents.childDeviceId, existingDevice.id)));
      }
    } else {
      const childName = (brand ? `${brand} ` : '') + (model || 'Child Device');
      const [inserted] = await tx
        .insert(childDevices)
        .values({
          parentId: parent.id,
          childName,
          deviceModel: model || 'Android Device',
          installationId,
          androidDeviceId: cleanSn,
          pairedAt: now,
          lastSeenAt: now,
          setupStep: 2,
          isUnpaired: false,
          bindingCompletedAt: null,
          ...deviceDetailsPatch(params),
        })
        .returning();
      if (!inserted) throw new Error('Failed to register child device');
      deviceId = inserted.id;
    }

    const deviceDisplayName = model || brand ? `${brand || ''} ${model || ''}`.trim() : 'Android Device';
    let activeSessionId = activeSession?.id;

    if (activeSessionId) {
      await tx
        .update(pairingSessions)
        .set({
          childDeviceId: deviceId,
          claimedAt: now,
          status: 'connecting',
          deviceModel: deviceDisplayName,
          installationId,
          qrClaimHash: claimHash ?? null,
        })
        .where(eq(pairingSessions.id, activeSessionId));
    } else {
      const [insertedSession] = await tx
        .insert(pairingSessions)
        .values({
          parentId: parent.id,
          status: 'connecting',
          childDeviceId: deviceId,
          claimedAt: now,
          deviceModel: deviceDisplayName,
          installationId,
          qrClaimHash: claimHash,
        })
        .returning({ id: pairingSessions.id });
      activeSessionId = insertedSession?.id;
    }

    return {
      code: 200,
      message: 'success',
      data: {
        isBound: true,
        deviceId,
        sessionId: activeSessionId,
        parentId: parent.id,
      },
    };
  });

  if (claimHash && txResult.data?.sessionId && !('alreadyConnected' in txResult.data && txResult.data.alreadyConnected)) {
    pairingEventBus.emit(`qr_bound:${claimHash}`, {
      sessionId: txResult.data.sessionId,
      deviceId: txResult.data.deviceId,
    });
  }

  return txResult;
}

// Enrollment-only delivery proof. The refresh token is derived from a high-entropy
// capability and a domain-separated server HMAC; only its digest is persisted.
// Re-delivery is limited to the exact unfinished, authorized session and original
// credential row. It is never available through device recognition or after ACK.
function enrollmentRefreshToken(mode: 'qr' | 'manual', proof: string, sessionId: string, deviceId: string, parentId: string, jti: string) {
  return crypto.createHmac('sha256', env.JWT_ACCESS_SECRET)
    .update(JSON.stringify(['child-enrollment-delivery-v1', mode, sessionId, deviceId, parentId, jti, proof]))
    .digest('hex');
}

async function deliverEnrollmentCredentials(
  tx: Tx, mode: 'qr' | 'manual', proof: string | undefined,
  sessionId: string, deviceId: string, parentId: string,
) {
  const records = await tx.select().from(childDeviceTokens)
    .where(and(eq(childDeviceTokens.deviceId, deviceId), eq(childDeviceTokens.pairingSessionId, sessionId)))
    .for('update');
  if (records.length) {
    const record = records.length === 1 ? records[0] : undefined;
    if (!proof || !record || record.isRevoked || record.parentId !== parentId ||
        record.expiresAt.getTime() <= Date.now()) {
      rejectEnrollment(409, 'Enrollment credentials were already delivered; resume the authorized receipt or start a newly authorized enrollment', 'ENROLLMENT_ALREADY_CLAIMED');
    }
    const refreshToken = enrollmentRefreshToken(mode, proof, sessionId, deviceId, parentId, record.currentJti);
    if (sha256(refreshToken) !== record.refreshTokenHash) {
      rejectEnrollment(409, 'Enrollment delivery authorization is no longer valid', 'ENROLLMENT_ALREADY_CLAIMED');
    }
    const token = jwt.sign({
      deviceId, parentId, role: 'child', jti: record.currentJti,
      iat: Math.floor(record.createdAt.getTime() / 1000),
    }, env.JWT_ACCESS_SECRET, { expiresIn: '1h' });
    return { token, refreshToken };
  }
  const [otherActive] = await tx.select({ id: childDeviceTokens.id }).from(childDeviceTokens)
    .where(and(eq(childDeviceTokens.deviceId, deviceId), eq(childDeviceTokens.isRevoked, false)))
    .limit(1);
  if (otherActive) {
    rejectEnrollment(409, 'Another credential delivery is still active', 'ENROLLMENT_CREDENTIAL_CONFLICT');
  }
  const now = new Date();
  const jti = crypto.randomUUID();
  const refreshToken = proof
    ? enrollmentRefreshToken(mode, proof, sessionId, deviceId, parentId, jti)
    : crypto.randomBytes(32).toString('hex');
  const token = jwt.sign({
    deviceId, parentId, role: 'child', jti, iat: Math.floor(now.getTime() / 1000),
  }, env.JWT_ACCESS_SECRET, { expiresIn: '1h' });
  await tx.insert(childDeviceTokens).values({
    deviceId, parentId, pairingSessionId: sessionId, currentJti: jti,
    refreshTokenHash: sha256(refreshToken), createdAt: now,
    expiresAt: new Date(now.getTime() + childTokenTtlMs),
  });
  return { token, refreshToken };
}

export async function claimQrEnrollment(params: {
  sn: string;
  installationId?: string;
  claimToken: string;
} & DeviceDetailsInput) {
  const cleanSn = params.sn?.trim();
  const cleanClaim = params.claimToken?.trim();
  if (!cleanSn) rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');
  if (!cleanClaim || cleanClaim.length < 16) rejectEnrollment(400, 'Valid QR claim token is required', 'INVALID_QR_CLAIM');

  const claimHash = sha256(cleanClaim);
  const deterministicInstId = getDeterministicInstallationId(cleanSn);
  const reqInstallationId = params.installationId || deterministicInstId;

  return unwrapTx(await db.transaction(async tx => {
    const [sessionSnapshot] = await tx
      .select()
      .from(pairingSessions)
      .where(eq(pairingSessions.qrClaimHash, claimHash))
      .limit(1);

    if (!sessionSnapshot || !sessionSnapshot.parentId || !sessionSnapshot.childDeviceId) {
      rejectEnrollment(404, 'QR enrollment claim is not ready or has expired', 'QR_CLAIM_UNAVAILABLE');
    }

    if (
      sessionSnapshot.installationId &&
      sessionSnapshot.installationId !== reqInstallationId &&
      sessionSnapshot.installationId !== deterministicInstId
    ) {
      rejectEnrollment(403, 'QR claim does not match this device installation', 'QR_CLAIM_DEVICE_MISMATCH');
    }

    const [parent] = await tx
      .select({ id: parentUsers.id, status: parentUsers.status, email: parentUsers.email, fullName: parentUsers.fullName })
      .from(parentUsers)
      .where(and(eq(parentUsers.id, sessionSnapshot.parentId), eq(parentUsers.status, 'active')))
      .for('update')
      .limit(1);
    if (!parent) rejectEnrollment(403, 'Guardian account is inactive', 'GUARDIAN_INACTIVE');
    await authorizedParent(tx, parent.id);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'parent-enrollment:' + sessionSnapshot.parentId}, 0))`);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'child-installation:' + (sessionSnapshot.installationId || reqInstallationId)}, 0))`);

    const [session] = await tx
      .select()
      .from(pairingSessions)
      .where(and(eq(pairingSessions.id, sessionSnapshot.id), eq(pairingSessions.parentId, parent.id)))
      .for('update')
      .limit(1);
    if (
      !session ||
      session.qrClaimHash !== claimHash ||
      session.childDeviceId !== sessionSnapshot.childDeviceId ||
      session.installationId !== sessionSnapshot.installationId ||
      session.acknowledgedAt !== null ||
      !['connecting', 'paired'].includes(session.status)
    ) {
      rejectEnrollment(409, 'QR pairing session is no longer active', 'ENROLLMENT_UNAVAILABLE');
    }
    if (
      session.installationId &&
      session.installationId !== reqInstallationId &&
      session.installationId !== deterministicInstId
    ) {
      rejectEnrollment(403, 'QR claim does not match this device installation', 'QR_CLAIM_DEVICE_MISMATCH');
    }
    if (isDeliveryExpired(session)) {
      await retireExpiredUnacknowledgedSession(tx, session);
      return {
        __reject: {
          statusCode: 410,
          message: 'QR enrollment delivery window expired',
          errorCode: 'ENROLLMENT_DELIVERY_EXPIRED',
        },
      };
    }

    const [device] = await tx
      .select()
      .from(childDevices)
      .where(and(eq(childDevices.id, session.childDeviceId!), matchDeviceIdentifierCondition(cleanSn, params.installationId)))
      .for('update')
      .limit(1);
    if (!device || device.isUnpaired || device.parentId !== parent.id) {
      rejectEnrollment(409, 'Device association is no longer valid', 'ENROLLMENT_STALE_ASSOCIATION');
    }
    if (device.bindingCompletedAt !== null) {
      rejectEnrollment(409, 'This device already has an active association with this guardian.', 'DEVICE_ALREADY_ENROLLED');
    }

    const detailsPatch = {
      ...(cleanOpt(params.model) ? { deviceModel: cleanOpt(params.model)! } : {}),
      ...deviceDetailsPatch(params),
    };
    if (Object.keys(detailsPatch).length > 0) {
      await tx.update(childDevices).set(detailsPatch).where(eq(childDevices.id, device.id));
    }

    const { token: deviceToken, refreshToken } = await deliverEnrollmentCredentials(tx, 'qr', cleanClaim, session.id, device.id, parent.id);

    return {
      code: 200,
      message: 'success',
      data: {
        isBound: true,
        token: deviceToken,
        refreshToken,
        parentId: parent.id,
        parentName: parent.fullName || maskEmail(parent.email),
        childDeviceId: device.id,
        sessionId: session.id,
      },
    };
  }));
}

export async function activateByChildCdkey(params: {
  cdkey: string;
  sn: string;
  isGuardUserActive?: boolean;
  operationToken?: string;
} & DeviceDetailsInput) {
  const { cdkey, sn, brand, model } = params;
  if (!cdkey || !/^[0-9]{9}$/.test(cdkey.trim())) {
    rejectEnrollment(400, 'Valid 9-digit Cdkey is required', 'INVALID_CDKEY');
  }
  if (!sn || !sn.trim()) {
    rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');
  }

  const cleanCode = cdkey.trim();
  const cleanSn = sn.trim();
  const proof = params.operationToken;
  if (proof !== undefined && !/^[a-f0-9]{64}$/.test(proof)) {
    rejectEnrollment(400, 'Invalid enrollment delivery proof', 'INVALID_ENROLLMENT_PROOF');
  }
  // Domain-separated from public QR claim hashes. This private capability is never shown in the QR.
  const manualClaimHash = proof ? sha256('manual-enrollment-v1:' + proof) : null;

  return unwrapTx(await db.transaction(async tx => {
    // 1. Resolve parent by permanent binding code
    let [parent] = await tx
      .select()
      .from(parentUsers)
      .where(and(eq(parentUsers.bindingCode, cleanCode), eq(parentUsers.status, 'active')))
      .for('update')
      .limit(1);

    if (!parent) {
      rejectEnrollment(404, 'Invalid pairing code', 'INVALID_PAIRING_CODE');
    }
    await authorizedParent(tx, parent!.id);

    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'parent-enrollment:' + parent!.id}, 0))`);

    const installationId = getDeterministicInstallationId(cleanSn);
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'child-installation:' + installationId}, 0))`);

    // Check if this device is ALREADY fully bound and finalized BEFORE touching sessions
    const [existingSnapshot] = await tx
      .select()
      .from(childDevices)
      .where(matchDeviceIdentifierCondition(cleanSn, installationId))
      .limit(1);

    if (existingSnapshot) {
      if (!existingSnapshot.isUnpaired) {
        if (existingSnapshot.parentId !== parent!.id) {
          rejectEnrollment(409, 'Device is already bound to another parent account', 'DEVICE_ALREADY_BOUND');
        }
        if (existingSnapshot.bindingCompletedAt !== null) {
          // Device already has an active, finalized association with this guardian.
          // Direct to recovery flow rather than allowing silent permanent code overwrite.
          rejectEnrollment(409, 'This device already has an active association with this guardian.', 'DEVICE_ALREADY_ENROLLED');
        }
        // If bindingCompletedAt is null, it is an unfinished/unacknowledged pairing with the same parent.
        // Fall through to reuse the existing device record and issue/re-issue credentials.
      }
      // If isUnpaired is true, device was explicitly unbound; allow clean re-enrollment.
    }

    // Resolve active session for this parent
    let [session] = await tx
      .select()
      .from(pairingSessions)
      .where(
        and(
          eq(pairingSessions.parentId, parent!.id),
          inArray(pairingSessions.status, ['pending', 'connecting'])
        )
      )
      .orderBy(desc(pairingSessions.createdAt))
      .for('update')
      .limit(1);

    if (!session) {
      rejectEnrollment(409, 'Open Add Device on the Parent app before pairing', 'ENROLLMENT_UNAVAILABLE');
    }
    if (isDeliveryExpired(session)) {
      await retireExpiredUnacknowledgedSession(tx, session);
      return { __reject: { statusCode: 410, message: 'Enrollment delivery window expired', errorCode: 'ENROLLMENT_DELIVERY_EXPIRED' } };
    }

    // Lock and re-read the exact device after the session lock; a concurrent removal
    // or reassignment must not leave us using the pre-lock ownership snapshot.
    const [existingDevice] = await tx.select().from(childDevices)
      .where(matchDeviceIdentifierCondition(cleanSn, installationId)).for('update').limit(1);
    if (existingDevice && !existingDevice.isUnpaired) {
      if (existingDevice.parentId !== parent.id) rejectEnrollment(409, 'Device is already bound to another parent account', 'DEVICE_ALREADY_BOUND');
      if (existingDevice.bindingCompletedAt !== null) rejectEnrollment(409, 'This device already has an active association with this guardian.', 'DEVICE_ALREADY_ENROLLED');
    }

    if (session.status === 'connecting') {
      if ((session.installationId && session.installationId !== installationId) ||
          (session.childDeviceId && (!existingDevice || session.childDeviceId !== existingDevice.id))) {
        rejectEnrollment(409, 'Another child device is currently connecting with this guardian', 'PAIRING_SESSION_CONFLICT');
      }
      if (session.qrClaimHash && session.qrClaimHash !== manualClaimHash) {
        rejectEnrollment(409, 'Enrollment is already authorized for a different delivery operation', 'ENROLLMENT_ALREADY_CLAIMED');
      }
      const [delivered] = await tx.select({ id: childDeviceTokens.id }).from(childDeviceTokens)
        .where(eq(childDeviceTokens.pairingSessionId, session.id)).limit(1);
      if (delivered) {
        if (!existingDevice || existingDevice.isUnpaired || session.qrClaimHash !== manualClaimHash) {
          rejectEnrollment(409, 'Enrollment delivery no longer matches the current association', 'ENROLLMENT_STALE_ASSOCIATION');
        }
        const { token, refreshToken } = await deliverEnrollmentCredentials(tx, 'manual', proof, session.id, existingDevice.id, parent.id);
        return { code: 200, message: 'success', data: {
          isBound: true, token, refreshToken, parentId: parent.id,
          parentName: parent.fullName || maskEmail(parent.email),
          childDeviceId: existingDevice.id, sessionId: session.id,
        } };
      }
    }

    const now = new Date();
    let deviceId: string;

    if (existingDevice) {
      deviceId = existingDevice.id;
      const isDifferentParent = existingDevice.parentId !== parent!.id;
      await tx
        .update(childDevices)
        .set({
          parentId: parent!.id,
          isUnpaired: false,
          unpairedAt: null,
          bindingCompletedAt: null,
          setupStep: 2,
          deviceModel: model || existingDevice.deviceModel || 'Android Device',
          androidDeviceId: cleanSn,
          installationId,
          lastSeenAt: now,
          ...deviceDetailsPatch(params),
          // Reset family-specific private profile if changing to a different parent
          ...(isDifferentParent ? {
            childName: (brand ? `${brand} ` : '') + (model || 'Child Device'),
            age: null,
            gender: 'unspecified',
            childAvatarId: 1,
            isLocked: false,
          } : {}),
        })
        .where(eq(childDevices.id, existingDevice.id));
      if (isDifferentParent) {
        await tx.delete(consents).where(and(eq(consents.subjectType, 'child_device'), eq(consents.childDeviceId, existingDevice.id)));
      }
    } else {
      const childName = (brand ? `${brand} ` : '') + (model || 'Child Device');
      const [inserted] = await tx
        .insert(childDevices)
        .values({
          parentId: parent!.id,
          childName,
          deviceModel: model || 'Android Device',
          installationId,
          androidDeviceId: cleanSn,
          pairedAt: now,
          lastSeenAt: now,
          setupStep: 2,
          isUnpaired: false,
          bindingCompletedAt: null,
          ...deviceDetailsPatch(params),
        })
        .returning();
      if (!inserted) throw new Error('Failed to register child device');
      deviceId = inserted.id;
    }

    await tx.update(pairingSessions).set({
      status: 'connecting', childDeviceId: deviceId, claimedAt: now,
      deviceModel: model || 'Android Device', installationId,
      qrClaimHash: manualClaimHash,
    }).where(eq(pairingSessions.id, session.id));

    const { token: deviceToken, refreshToken } = await deliverEnrollmentCredentials(tx, 'manual', proof, session.id, deviceId, parent.id);

    return {
      code: 200,
      message: 'success',
      data: {
        isBound: true,
        token: deviceToken,
        refreshToken,
        parentId: parent.id,
        parentName: parent.fullName || maskEmail(parent.email),
        childDeviceId: deviceId,
        sessionId: session.id,
      },
    };
  }));
}

export async function deviceUsersSignin(params: {
  sn: string;
  timestamp?: number;
  installationId?: string;
} & DeviceDetailsInput) {
  const res = await reconnectBoundChildDevice(params);
  if (res.state === 'new_device') {
    return { code: 200, message: 'Device not recognized', data: { IsGuardBind: false, state: 'new_device', UserToken: null, RefreshToken: null } };
  }
  if (res.state === 'unbound') {
    return { code: 200, message: 'Device unbound', data: { IsGuardBind: false, state: 'unbound', UserToken: null, RefreshToken: null } };
  }
  if (res.state === 'parent_inactive') {
    return { code: 200, message: 'Guardian account inactive', data: { IsGuardBind: false, state: 'parent_inactive', UserToken: null, RefreshToken: null } };
  }
  if (res.state === 'pairing_incomplete') {
    return { code: 200, message: 'Pairing incomplete', data: { IsGuardBind: false, state: 'pairing_incomplete', UserToken: null, RefreshToken: null } };
  }
  return {
    code: 200,
    message: 'Device recognized',
    data: {
      IsGuardBind: true,
      state: 'connected',
      deviceId: res.deviceId,
      parentId: res.parentId,
      childName: res.childName,
      DeviceId: res.deviceId,
      UserId: res.deviceId,
      GuardUserId: res.parentId,
      GuardUserName: res.childName,
      Name: res.childName,
      UserToken: res.deviceToken,
      RefreshToken: res.refreshToken,
    },
  };
}

export async function probeChildCdkey(params: { cdkey: string }) {
  const { cdkey } = params;
  if (!cdkey || !/^[0-9]{9}$/.test(cdkey.trim())) {
    rejectEnrollment(400, 'Valid 9-digit Cdkey is required', 'INVALID_CDKEY');
  }
  const cleanCode = cdkey.trim();

  // 1. Resolve parent by permanent binding code
  const [parentByCode] = await db
    .select({ id: parentUsers.id, email: parentUsers.email })
    .from(parentUsers)
    .where(and(eq(parentUsers.bindingCode, cleanCode), eq(parentUsers.status, 'active')))
    .limit(1);

  if (parentByCode) {
    return {
      code: 200,
      message: 'Pairing code accepted',
      data: {
        valid: true,
        parentEmail: maskEmail(parentByCode.email),
      },
    };
  }

  return rejectEnrollment(404, 'Invalid pairing code', 'INVALID_PAIRING_CODE');
}

