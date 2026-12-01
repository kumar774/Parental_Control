import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import jwt from 'jsonwebtoken';

export const pairingEventBus = new EventEmitter();
pairingEventBus.setMaxListeners(200);
import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index';
import { childDevices, childDeviceTokens, childDeviceConsents, pairingSessions, parentConsents, parentUsers, parentVerificationTokens, PairingSession } from '../db/schema/parental-control';
import { env } from '../config/env';
import { sha256 } from '../utils/crypto-vault';

export interface PendingQrClaim {
  claimHash: string;
  sessionId: string;
  deviceId: string;
  parentId: string;
  installationId: string;
  expiresAt: number;
}

const pendingQrClaims = new Map<string, PendingQrClaim>();

export function pruneExpiredQrClaims(now = Date.now()): void {
  for (const [k, v] of pendingQrClaims.entries()) {
    if (v.expiresAt <= now) pendingQrClaims.delete(k);
  }
}

export function getPendingQrClaim(claimHash: string): PendingQrClaim | undefined {
  pruneExpiredQrClaims();
  return pendingQrClaims.get(claimHash);
}

export function clearPendingQrClaimsForSession(sessionId: string): void {
  for (const [k, v] of pendingQrClaims.entries()) {
    if (v.sessionId === sessionId) pendingQrClaims.delete(k);
  }
}

export function hashRecoveryCode(deviceId: string, recoveryCode: string): string {
  const keyHex = env.VERIFICATION_OTP_HMAC_KEY;
  if (!keyHex) {
    throw new Error('[Security FATAL] VERIFICATION_OTP_HMAC_KEY is required for recovery code verification');
  }
  const secret = Buffer.from(keyHex, 'hex');
  return crypto
    .createHmac('sha256', secret)
    .update(`child_recovery:${deviceId}:${recoveryCode.trim()}`)
    .digest('hex');
}

export async function invalidateDeviceRecoveryTokens(tx: Tx, deviceId: string, now = new Date()): Promise<void> {
  await tx
    .update(parentVerificationTokens)
    .set({ isUsed: true, status: 'invalidated', usedAt: now })
    .where(
      and(
        eq(parentVerificationTokens.childDeviceId, deviceId),
        eq(parentVerificationTokens.type, 'child_device_recovery'),
        eq(parentVerificationTokens.isUsed, false)
      )
    );
}

export async function invalidateParentRecoveryTokens(tx: Tx, parentId: string, now = new Date()): Promise<void> {
  await tx
    .update(parentVerificationTokens)
    .set({ isUsed: true, status: 'invalidated', usedAt: now })
    .where(
      and(
        eq(parentVerificationTokens.parentId, parentId),
        eq(parentVerificationTokens.type, 'child_device_recovery'),
        eq(parentVerificationTokens.isUsed, false)
      )
    );
}

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
export const consentType = 'parental_supervision';
export const policyVersion = 'v1.0';
export const consentFor = (parentId: string) => and(eq(parentConsents.parentId, parentId),
  eq(parentConsents.policyVersion, policyVersion), eq(parentConsents.consentType, consentType));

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

export function isDeliveryExpired(s: PairingSession, now = Date.now()): boolean {
  if (s.acknowledgedAt) return false;
  if (s.status === 'paired' || s.status === 'connecting') {
    return Boolean(s.claimedAt) && now - s.claimedAt!.getTime() > deliveryWindow;
  }
  return false;
}

export async function authorizedParent(tx: Tx, parentId: string) {
  const [record] = await tx.select({email:parentUsers.email}).from(parentUsers)
    .innerJoin(parentConsents, consentFor(parentId))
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
  if (!current || current.acknowledgedAt || !['paired', 'connecting'].includes(current.status)
    || current.childDeviceId !== s.childDeviceId || current.parentId !== s.parentId) return s;
  const now = new Date();
  const [updated] = await tx
    .update(pairingSessions)
    .set({ status: reason === 'enrollment_expired' ? 'expired' : 'canceled' })
    .where(
      and(
        eq(pairingSessions.id, s.id),
        inArray(pairingSessions.status, ['paired', 'connecting']),
        isNull(pairingSessions.acknowledgedAt)
      )
    )
    .returning();
  if (s.childDeviceId) {
    const [device] = await tx
      .select({ bindingCompletedAt: childDevices.bindingCompletedAt })
      .from(childDevices)
      .where(eq(childDevices.id, s.childDeviceId))
      .for('update').limit(1);

    // No state or token cleanup is allowed unless this exact unfinished session was retired.
    if (updated && device && device.bindingCompletedAt === null) {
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
        .set({ status: 'paired', acknowledgedAt: ackNow })
        .where(and(eq(pairingSessions.id, s.id), isNull(pairingSessions.acknowledgedAt), inArray(pairingSessions.status, ['paired', 'connecting'])))
        .returning({ id: pairingSessions.id });
      if (!acknowledgedSession) throw new Error('Enrollment ACK lost its locked session row');
      emittedSessionId = s.id;
    }
    return { status: 'acknowledged', deviceId, parentId };
  });
  const unwrapped = unwrapTx(res);
  if (emittedSessionId) {
    clearPendingQrClaimsForSession(emittedSessionId);
    pairingEventBus.emit(`paired:${emittedSessionId}`, { deviceId, childName: 'Child Device' });
  }
  return unwrapped;
}

export async function restoreBinding(hardwareId: string, _deviceBrand?: string, _deviceModel?: string, installationId?: string) {
  const cleanSn = hardwareId.trim();
  const [device] = await db.select({
    id: childDevices.id,
    deviceModel: childDevices.deviceModel,
    parentId: childDevices.parentId,
    isUnpaired: childDevices.isUnpaired,
    bindingCompletedAt: childDevices.bindingCompletedAt,
  })
    .from(childDevices)
    .where(matchDeviceIdentifierCondition(cleanSn, installationId))
    .orderBy(desc(childDevices.pairedAt), desc(childDevices.lastSeenAt))
    .limit(1);
  if (!device) return { restored: false, state: 'new_device', recoveryRequired: false };
  if (device.isUnpaired) return { restored: false, state: 'unbound', recoveryRequired: false };
  const [parent] = await db.select({ status: parentUsers.status }).from(parentUsers).where(eq(parentUsers.id, device.parentId)).limit(1);
  if (!parent || parent.status !== 'active') return { restored: false, state: 'revoked', recoveryRequired: false };
  return {
    restored: false,
    state: device.bindingCompletedAt ? 'recovery_required' : 'pairing_incomplete',
    recoveryRequired: Boolean(device.bindingCompletedAt),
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
      if (existingActive.status === 'connecting' && isDeliveryExpired(existingActive)) {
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

export function matchDeviceIdentifierCondition(cleanSn: string, installationId?: string) {
  const deterministicId = getDeterministicInstallationId(cleanSn);
  const targetId = installationId || (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanSn) ? cleanSn : deterministicId);
  const legacyRawMd5 = crypto.createHash('md5').update(cleanSn.startsWith('AnID') ? cleanSn : `AnID${cleanSn}`).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');
  const rawAndroidId = cleanSn.startsWith('AnID') ? cleanSn.replace(/^AnID/, '') : cleanSn;
  const prefixedAndroidId = cleanSn.startsWith('AnID') ? cleanSn : `AnID${cleanSn}`;

  return or(
    eq(childDevices.installationId, targetId),
    eq(childDevices.installationId, deterministicId),
    eq(childDevices.installationId, legacyRawMd5),
    eq(childDevices.androidDeviceId, cleanSn),
    eq(childDevices.androidDeviceId, rawAndroidId),
    eq(childDevices.androidDeviceId, prefixedAndroidId)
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
    const [activeSession] = await tx
      .select()
      .from(pairingSessions)
      .where(and(eq(pairingSessions.parentId, parent.id), inArray(pairingSessions.status, ['pending', 'connecting'])))
      .orderBy(desc(pairingSessions.createdAt))
      .for('update')
      .limit(1);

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
        await tx.delete(childDeviceConsents).where(eq(childDeviceConsents.childDeviceId, existingDevice.id));
        await invalidateDeviceRecoveryTokens(tx, existingDevice.id, now);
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
    pruneExpiredQrClaims();
    pendingQrClaims.set(claimHash, {
      claimHash,
      sessionId: txResult.data.sessionId,
      deviceId: txResult.data.deviceId,
      parentId: txResult.data.parentId,
      installationId,
      expiresAt: Date.now() + 15 * 60 * 1000,
    });
    pairingEventBus.emit(`qr_bound:${claimHash}`, {
      sessionId: txResult.data.sessionId,
      deviceId: txResult.data.deviceId,
    });
  }

  return txResult;
}

export async function claimQrEnrollment(params: {
  sn: string;
  installationId?: string;
  claimToken: string;
}) {
  const cleanSn = params.sn?.trim();
  const cleanClaim = params.claimToken?.trim();
  if (!cleanSn) rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');
  if (!cleanClaim || cleanClaim.length < 16) rejectEnrollment(400, 'Valid QR claim token is required', 'INVALID_QR_CLAIM');

  const claimHash = sha256(cleanClaim);
  const claim = getPendingQrClaim(claimHash);
  if (!claim) {
    rejectEnrollment(404, 'QR enrollment claim is not ready or has expired', 'QR_CLAIM_UNAVAILABLE');
  }

  const reqInstallationId = params.installationId || getDeterministicInstallationId(cleanSn);
  if (claim.installationId !== reqInstallationId && claim.installationId !== getDeterministicInstallationId(cleanSn)) {
    rejectEnrollment(403, 'QR claim does not match this device installation', 'QR_CLAIM_DEVICE_MISMATCH');
  }

  return db.transaction(async tx => {
    const [parent] = await tx
      .select({ id: parentUsers.id, status: parentUsers.status, email: parentUsers.email, fullName: parentUsers.fullName })
      .from(parentUsers)
      .where(and(eq(parentUsers.id, claim.parentId), eq(parentUsers.status, 'active')))
      .for('update')
      .limit(1);
    if (!parent) rejectEnrollment(403, 'Guardian account is inactive', 'GUARDIAN_INACTIVE');

    const [session] = await tx
      .select()
      .from(pairingSessions)
      .where(and(eq(pairingSessions.id, claim.sessionId), eq(pairingSessions.parentId, parent.id)))
      .for('update')
      .limit(1);
    if (!session || (session.status !== 'connecting' && !(session.status === 'paired' && !session.acknowledgedAt))) {
      rejectEnrollment(409, 'QR pairing session is no longer active', 'ENROLLMENT_UNAVAILABLE');
    }
    if (isDeliveryExpired(session)) {
      await retireExpiredUnacknowledgedSession(tx, session);
      rejectEnrollment(410, 'QR enrollment delivery window expired', 'ENROLLMENT_DELIVERY_EXPIRED');
    }

    const [device] = await tx
      .select()
      .from(childDevices)
      .where(and(eq(childDevices.id, claim.deviceId), matchDeviceIdentifierCondition(cleanSn, params.installationId)))
      .for('update')
      .limit(1);
    if (!device || device.isUnpaired || device.parentId !== parent.id) {
      rejectEnrollment(409, 'Device association is no longer valid', 'ENROLLMENT_STALE_ASSOCIATION');
    }

    const now = new Date();
    await tx
      .update(childDeviceTokens)
      .set({ isRevoked: true, revokedAt: now, revocationReason: 'qr_claimed' })
      .where(and(eq(childDeviceTokens.deviceId, device.id), eq(childDeviceTokens.isRevoked, false)));

    const jti = crypto.randomUUID();
    const deviceToken = jwt.sign(
      { deviceId: device.id, parentId: parent.id, role: 'child', jti },
      env.JWT_ACCESS_SECRET,
      { expiresIn: '1h' }
    );
    const refreshToken = crypto.randomBytes(32).toString('hex');
    await tx.insert(childDeviceTokens).values({
      deviceId: device.id,
      parentId: parent.id,
      pairingSessionId: session.id,
      currentJti: jti,
      refreshTokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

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
  });
}

export async function activateByChildCdkey(params: {
  cdkey: string;
  sn: string;
  brand?: string;
  model?: string;
  mac?: string;
  isGuardUserActive?: boolean;
}) {
  const { cdkey, sn, brand, model } = params;
  if (!cdkey || !/^[0-9]{9}$/.test(cdkey.trim())) {
    rejectEnrollment(400, 'Valid 9-digit Cdkey is required', 'INVALID_CDKEY');
  }
  if (!sn || !sn.trim()) {
    rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');
  }

  const cleanCode = cdkey.trim();
  const cleanSn = sn.trim();

  return db.transaction(async tx => {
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
    const [existingDevice] = await tx
      .select()
      .from(childDevices)
      .where(matchDeviceIdentifierCondition(cleanSn, installationId))
      .limit(1);

    if (existingDevice) {
      if (!existingDevice.isUnpaired) {
        if (existingDevice.parentId !== parent!.id) {
          rejectEnrollment(409, 'Device is already bound to another parent account', 'DEVICE_ALREADY_BOUND');
        }
        if (existingDevice.bindingCompletedAt !== null) {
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

    // Prevent connecting session target overwrite
    if (session && session.status === 'connecting') {
      const sessionInstId = session.installationId;
      const isDifferentDevice = sessionInstId && sessionInstId !== installationId;

      if (isDifferentDevice) {
        rejectEnrollment(409, 'Another child device is currently connecting with this guardian', 'PAIRING_SESSION_CONFLICT');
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
        await tx.delete(childDeviceConsents).where(eq(childDeviceConsents.childDeviceId, existingDevice.id));
        await invalidateDeviceRecoveryTokens(tx, existingDevice.id, now);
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
        })
        .returning();
      if (!inserted) throw new Error('Failed to register child device');
      deviceId = inserted.id;
    }

    if (session) {
      await tx
        .update(pairingSessions)
        .set({
          status: 'connecting',
          childDeviceId: deviceId,
          claimedAt: now,
          deviceModel: model || 'Android Device',
          installationId,
        })
        .where(eq(pairingSessions.id, session.id));
    } else {
      const [newSession] = await tx
        .insert(pairingSessions)
        .values({
          parentId: parent!.id,
          status: 'connecting',
          childDeviceId: deviceId,
          claimedAt: now,
          deviceModel: model || 'Android Device',
          installationId,
        })
        .returning();
      session = newSession;
    }

    await tx
      .update(childDeviceTokens)
      .set({
        isRevoked: true,
        revokedAt: now,
        revocationReason: 'cdkey_activated',
      })
      .where(and(eq(childDeviceTokens.deviceId, deviceId), eq(childDeviceTokens.isRevoked, false)));

    const jti = crypto.randomUUID();
    const deviceToken = jwt.sign(
      { deviceId, parentId: parent!.id, role: 'child', jti },
      env.JWT_ACCESS_SECRET,
      { expiresIn: '1h' }
    );
    const refreshToken = crypto.randomBytes(32).toString('hex');
    await tx.insert(childDeviceTokens).values({
      deviceId,
      parentId: parent!.id,
      pairingSessionId: session?.id ?? null,
      currentJti: jti,
      refreshTokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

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
        sessionId: session?.id ?? null,
      },
    };
  });
}

export async function deviceUsersSignin(params: {
  sn: string;
  brand?: string;
  model?: string;
  mac?: string;
  timestamp?: number;
  installationId?: string;
}) {
  const cleanSn = params.sn?.trim();
  if (!cleanSn) rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');
  const [device] = await db.select({
    id: childDevices.id,
    deviceModel: childDevices.deviceModel,
    parentId: childDevices.parentId,
    isUnpaired: childDevices.isUnpaired,
    bindingCompletedAt: childDevices.bindingCompletedAt,
  }).from(childDevices)
    .where(matchDeviceIdentifierCondition(cleanSn, params.installationId))
    .orderBy(desc(childDevices.pairedAt), desc(childDevices.lastSeenAt))
    .limit(1);
  if (!device) {
    return { code: 200, message: 'Device not recognized', data: { IsGuardBind: false, state: 'new_device', recoveryRequired: false, UserToken: null, RefreshToken: null } };
  }
  if (device.isUnpaired) {
    return { code: 200, message: 'Device unbound', data: { IsGuardBind: false, state: 'unbound', recoveryRequired: false, UserToken: null, RefreshToken: null } };
  }
  const [parent] = await db.select({ status: parentUsers.status }).from(parentUsers).where(eq(parentUsers.id, device.parentId)).limit(1);
  const active = parent?.status === 'active';
  return {
    code: 200,
    message: active ? 'Device recognized' : 'Device unavailable',
    data: {
      IsGuardBind: active && device.bindingCompletedAt !== null,
      state: !active ? 'revoked' : device.bindingCompletedAt !== null ? 'recovery_required' : 'pairing_incomplete',
      recoveryRequired: active && device.bindingCompletedAt !== null,
      UserToken: null,
      RefreshToken: null,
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
    .select({ id: parentUsers.id })
    .from(parentUsers)
    .where(and(eq(parentUsers.bindingCode, cleanCode), eq(parentUsers.status, 'active')))
    .limit(1);

  if (parentByCode) {
    return {
      code: 200,
      message: 'Pairing code accepted',
      data: { valid: true },
    };
  }

  return rejectEnrollment(404, 'Invalid pairing code', 'INVALID_PAIRING_CODE');
}

