import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import jwt from 'jsonwebtoken';

export const pairingEventBus = new EventEmitter();
pairingEventBus.setMaxListeners(200);
import { and, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db/index';
import { childDevices, childDeviceTokens, pairingSessions, parentConsents, parentUsers, PairingSession } from '../db/schema/parental-control';
import { env } from '../config/env';
import { sha256 } from '../utils/crypto-vault';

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
  if (s.acknowledgedAt || (s.status !== 'paired' && s.status !== 'connecting')) return s;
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
    await tx
      .update(childDevices)
      .set({ isUnpaired: true, unpairedAt: now })
      .where(
        and(
          eq(childDevices.id, s.childDeviceId),
          eq(childDevices.isUnpaired, false),
          isNull(childDevices.bindingCompletedAt),
          sql`NOT EXISTS (SELECT 1 FROM ${pairingSessions} ps WHERE ps.child_device_id = ${childDevices.id} AND ps.acknowledged_at IS NOT NULL)`
        )
      );
    await tx
      .update(childDeviceTokens)
      .set({ isRevoked: true, revokedAt: now, revocationReason: reason })
      .where(and(eq(childDeviceTokens.deviceId, s.childDeviceId), eq(childDeviceTokens.isRevoked, false)));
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
    if (s.status !== 'paired' && s.status !== 'connecting') {
      return { __reject: { statusCode: 409, message: 'Enrollment unavailable', errorCode: 'ENROLLMENT_UNAVAILABLE' } };
    }
    if (!s.acknowledgedAt) {
      const ackNow = new Date();
      await tx
        .update(pairingSessions)
        .set({ status: 'paired', acknowledgedAt: ackNow })
        .where(eq(pairingSessions.id, s.id));
      await tx
        .update(childDevices)
        .set({ bindingCompletedAt: ackNow })
        .where(eq(childDevices.id, deviceId));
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

export async function restoreBinding(hardwareId: string, _deviceBrand?: string, deviceModel?: string, installationId?: string) {
  const cleanSn = hardwareId.trim();
  const targetId = installationId || (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanSn)
      ? cleanSn
      : getDeterministicInstallationId(cleanSn)
  );

  const res = await db.transaction(async tx => {
    const [device] = await tx
      .select()
      .from(childDevices)
      .where(
        and(
          or(
            eq(childDevices.installationId, targetId),
            eq(childDevices.androidDeviceId, cleanSn)
          ),
          eq(childDevices.isUnpaired, false)
        )
      )
      .limit(1);

    if (!device) {
      return { restored: false, message: 'No active device binding found' };
    }

    const [parent] = await tx
      .select({ id: parentUsers.id, email: parentUsers.email, fullName: parentUsers.fullName })
      .from(parentUsers)
      .where(and(eq(parentUsers.id, device.parentId), eq(parentUsers.status, 'active')))
      .limit(1);

    if (!parent) {
      return { restored: false, message: 'Guardian account is inactive' };
    }

    const [connectingSession] = await tx
      .select({ id: pairingSessions.id, installationId: pairingSessions.installationId, claimedAt: pairingSessions.claimedAt })
      .from(pairingSessions)
      .where(and(eq(pairingSessions.childDeviceId, device.id), eq(pairingSessions.status, 'connecting')))
      .orderBy(desc(pairingSessions.createdAt))
      .limit(1);

    const isNewlyConnecting = Boolean(connectingSession && connectingSession.id);
    const sessionInstId = connectingSession?.installationId;
    const isInstallationAuthorized = Boolean(
      isNewlyConnecting &&
      (!sessionInstId || sessionInstId === targetId || sessionInstId === device.installationId)
    );

    // Hardware SN is recognition data, not authentication.
    // If there is no active parent-approved connecting session matching the installation, recognize without issuing credentials.
    if (!isInstallationAuthorized) {
      return {
        restored: false,
        deviceId: device.id,
        parentId: device.parentId,
        childName: device.childName,
        setupStep: device.setupStep,
        parentEmail: maskEmail(parent.email),
        message: device.bindingCompletedAt !== null
          ? 'Device is already connected to guardian account'
          : 'No active pairing session found for incomplete binding',
      };
    }

    const now = new Date();
    await tx
      .update(childDevices)
      .set({
        lastSeenAt: now,
        ...(deviceModel ? { deviceModel } : {}),
      })
      .where(eq(childDevices.id, device.id));

    // Stop unnecessary token generation on rapid polling retries: revoke unacknowledged token with explicit reason
    await tx
      .update(childDeviceTokens)
      .set({ isRevoked: true, revokedAt: now, revocationReason: 'authorized_credential_delivery' })
      .where(and(eq(childDeviceTokens.deviceId, device.id), eq(childDeviceTokens.isRevoked, false)));

    const jti = crypto.randomUUID();
    const deviceToken = jwt.sign(
      { deviceId: device.id, parentId: device.parentId, role: 'child', jti },
      env.JWT_ACCESS_SECRET,
      { expiresIn: '1h' }
    );
    const refreshToken = crypto.randomBytes(32).toString('hex');
    await tx.insert(childDeviceTokens).values({
      deviceId: device.id,
      parentId: device.parentId,
      currentJti: jti,
      refreshTokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    return {
      restored: true,
      deviceId: device.id,
      parentId: device.parentId,
      childName: device.childName,
      setupStep: device.setupStep,
      parentEmail: maskEmail(parent.email),
      deviceToken,
      refreshToken,
      sessionId: connectingSession?.id ?? null,
    };
  });
  return unwrapTx(res);
}

export async function getOrCreatePermanentBindCode(parentId: string): Promise<{ code: string; sessionId: string }> {
  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'parent-enrollment:' + parentId}, 0))`);
    const [parent] = await tx
      .select()
      .from(parentUsers)
      .where(and(eq(parentUsers.id, parentId), eq(parentUsers.status, 'active')))
      .limit(1);
    if (!parent) rejectEnrollment(404, 'Guardian account not found', 'GUARDIAN_NOT_FOUND');
    await authorizedParent(tx, parentId);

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

export async function bindDeviceByHardware(params: {
  sn: string;
  brand?: string;
  model?: string;
  mac?: string;
  guardUserId: string;
}) {
  const { sn, brand, model, guardUserId } = params;
  if (!sn || !sn.trim()) rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');
  if (!guardUserId || !guardUserId.trim()) rejectEnrollment(400, 'Valid GuardUserId is required', 'INVALID_GUARD_USER_ID');

  const cleanSn = sn.trim();
  const installationId = getDeterministicInstallationId(cleanSn);
  const legacyRawMd5 = crypto.createHash('md5').update(cleanSn.startsWith('AnID') ? cleanSn : `AnID${cleanSn}`).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

  return db.transaction(async tx => {
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'parent-enrollment:' + guardUserId}, 0))`);
    const [parent] = await tx
      .select()
      .from(parentUsers)
      .where(and(eq(parentUsers.id, guardUserId), eq(parentUsers.status, 'active')))
      .limit(1);

    if (!parent) rejectEnrollment(404, 'Guardian account not found', 'GUARDIAN_NOT_FOUND');
    await authorizedParent(tx, guardUserId);

    const [existingDevice] = await tx
      .select()
      .from(childDevices)
      .where(
        or(
          eq(childDevices.installationId, installationId),
          eq(childDevices.installationId, legacyRawMd5),
          eq(childDevices.androidDeviceId, cleanSn),
          eq(childDevices.androidDeviceId, cleanSn.startsWith('AnID') ? cleanSn.replace(/^AnID/, '') : cleanSn)
        )
      )
      .limit(1);

    const now = new Date();
    let deviceId: string;

    if (existingDevice) {
      if (existingDevice.parentId !== parent.id && !existingDevice.isUnpaired) {
        rejectEnrollment(409, 'Device is already bound to another parent account', 'DEVICE_ALREADY_BOUND');
      }
      if (existingDevice.parentId === parent.id && !existingDevice.isUnpaired && existingDevice.bindingCompletedAt !== null) {
        return {
          code: 200,
          message: 'Device already connected',
          data: {
            isBound: true,
            isAlreadyBound: true,
            alreadyConnected: true,
            deviceId: existingDevice.id,
            sessionId: null,
            parentId: parent.id,
          },
        };
      }
    }

    // Check active session conflict before mutating database or issuing credentials
    const [activeSession] = await tx
      .select()
      .from(pairingSessions)
      .where(and(eq(pairingSessions.parentId, parent.id), inArray(pairingSessions.status, ['pending', 'connecting'])))
      .orderBy(desc(pairingSessions.createdAt))
      .for('update')
      .limit(1);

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
          } : {}),
        })
        .where(eq(childDevices.id, existingDevice.id));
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
      .limit(1);

    if (!parent) {
      rejectEnrollment(404, 'Invalid pairing code', 'INVALID_PAIRING_CODE');
    }
    await authorizedParent(tx, parent!.id);

    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${'parent-enrollment:' + parent!.id}, 0))`);

    const installationId = getDeterministicInstallationId(cleanSn);
    const legacyRawMd5 = crypto.createHash('md5').update(cleanSn.startsWith('AnID') ? cleanSn : `AnID${cleanSn}`).digest('hex').replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5');

    // Check if this device is ALREADY fully bound and finalized BEFORE touching sessions
    const [existingDevice] = await tx
      .select()
      .from(childDevices)
      .where(
        or(
          eq(childDevices.installationId, installationId),
          eq(childDevices.installationId, legacyRawMd5),
          eq(childDevices.androidDeviceId, cleanSn),
          eq(childDevices.androidDeviceId, cleanSn.startsWith('AnID') ? cleanSn.replace(/^AnID/, '') : cleanSn)
        )
      )
      .limit(1);

    if (existingDevice) {
      if (existingDevice.parentId !== parent!.id && !existingDevice.isUnpaired) {
        rejectEnrollment(409, 'Device is already bound to another parent account', 'DEVICE_ALREADY_BOUND');
      }
      if (existingDevice.parentId === parent!.id && !existingDevice.isUnpaired && existingDevice.bindingCompletedAt !== null) {
        const now = new Date();
        const jti = crypto.randomUUID();
        const deviceToken = jwt.sign(
          { deviceId: existingDevice.id, parentId: parent!.id, role: 'child', jti },
          env.JWT_ACCESS_SECRET,
          { expiresIn: '1h' }
        );
        const refreshToken = crypto.randomBytes(32).toString('hex');
        const refreshHash = crypto.createHash('sha256').update(refreshToken).digest('hex');

        // Revoke prior active tokens with explicit audit reason
        await tx
          .update(childDeviceTokens)
          .set({ isRevoked: true, revokedAt: now, revocationReason: 'authorized_reinstall_recovery' })
          .where(and(eq(childDeviceTokens.deviceId, existingDevice.id), eq(childDeviceTokens.isRevoked, false)));

        // Mint fresh credentials for recognized, authorized device
        await tx.insert(childDeviceTokens).values({
          deviceId: existingDevice.id,
          parentId: parent!.id,
          currentJti: jti,
          refreshTokenHash: refreshHash,
          expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000), // 30 days
        });

        // Update device last seen without modifying bindingCompletedAt, childName or setupStep
        await tx
          .update(childDevices)
          .set({
            lastSeenAt: now,
            ...(model ? { deviceModel: model } : {}),
          })
          .where(eq(childDevices.id, existingDevice.id));

        return {
          code: 200,
          message: 'Device successfully restored and authenticated',
          data: {
            isBound: true,
            isAlreadyBound: true,
            alreadyConnected: true,
            deviceId: existingDevice.id,
            sessionId: null,
            parentId: parent!.id,
            parentName: parent!.fullName || maskEmail(parent!.email),
            token: deviceToken,
            refreshToken,
            setupStep: existingDevice.setupStep,
          },
        };
      }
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
      const sessionChildId = session.childDeviceId;
      const isDifferentDevice =
        (sessionInstId && sessionInstId !== installationId) ||
        (sessionChildId && existingDevice && sessionChildId !== existingDevice.id);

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
          } : {}),
        })
        .where(eq(childDevices.id, existingDevice.id));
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
  const { sn, model } = params;
  if (!sn || !sn.trim()) {
    rejectEnrollment(400, 'Valid SN is required', 'INVALID_SN');
  }

  const cleanSn = sn.trim();
  const targetInstallationId = params.installationId || (
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(cleanSn)
      ? cleanSn
      : getDeterministicInstallationId(cleanSn)
  );

  return db.transaction(async tx => {
    const [device] = await tx
      .select()
      .from(childDevices)
      .where(
        and(
          or(
            eq(childDevices.installationId, targetInstallationId),
            eq(childDevices.androidDeviceId, cleanSn)
          ),
          eq(childDevices.isUnpaired, false)
        )
      )
      .limit(1);

    if (!device) {
      return {
        code: 200,
        message: 'Device not bound',
        data: {
          IsGuardBind: false,
          UserId: null,
          UserToken: null,
          RefreshToken: null,
          GuardUserId: null,
          GuardUserName: null,
        },
      };
    }

    const [parent] = await tx
      .select()
      .from(parentUsers)
      .where(and(eq(parentUsers.id, device.parentId), eq(parentUsers.status, 'active')))
      .limit(1);

    if (!parent) {
      return {
        code: 200,
        message: 'Guardian account inactive or removed',
        data: {
          IsGuardBind: false,
          UserId: null,
          UserToken: null,
          RefreshToken: null,
          GuardUserId: null,
          GuardUserName: null,
        },
      };
    }

    const [connectingSession] = await tx
      .select({
        id: pairingSessions.id,
        installationId: pairingSessions.installationId,
        claimedAt: pairingSessions.claimedAt,
      })
      .from(pairingSessions)
      .where(and(eq(pairingSessions.childDeviceId, device.id), eq(pairingSessions.status, 'connecting')))
      .orderBy(desc(pairingSessions.createdAt))
      .limit(1);

    const isNewlyConnecting = Boolean(connectingSession && connectingSession.id);
    const sessionInstId = connectingSession?.installationId;
    const isInstallationAuthorized = Boolean(
      isNewlyConnecting &&
      (!sessionInstId || sessionInstId === targetInstallationId || sessionInstId === device.installationId)
    );

    // Hardware SN is recognition data, not authentication.
    // If there is no active parent-approved connecting session matching the authorized installation, recognize without issuing credentials.
    if (!isInstallationAuthorized) {
      return {
        code: 200,
        message: device.bindingCompletedAt !== null
          ? 'Device recognized; already connected to guardian account'
          : 'Device recognized; pairing not completed',
        data: {
          IsGuardBind: device.bindingCompletedAt !== null,
          UserId: device.id,
          UserToken: null,
          RefreshToken: null,
          SessionId: null,
          GuardUserId: parent.id,
          GuardUserName: parent.fullName || maskEmail(parent.email),
        },
      };
    }

    const now = new Date();
    await tx
      .update(childDevices)
      .set({
        lastSeenAt: now,
        ...(model ? { deviceModel: model } : {}),
      })
      .where(eq(childDevices.id, device.id));

    await tx
      .update(childDeviceTokens)
      .set({ isRevoked: true, revokedAt: now, revocationReason: 'authorized_credential_delivery' })
      .where(and(eq(childDeviceTokens.deviceId, device.id), eq(childDeviceTokens.isRevoked, false)));

    const jti = crypto.randomUUID();
    const deviceToken = jwt.sign(
      { deviceId: device.id, parentId: device.parentId, role: 'child', jti },
      env.JWT_ACCESS_SECRET,
      { expiresIn: '1h' }
    );
    const refreshToken = crypto.randomBytes(32).toString('hex');
    await tx.insert(childDeviceTokens).values({
      deviceId: device.id,
      parentId: device.parentId,
      currentJti: jti,
      refreshTokenHash: sha256(refreshToken),
      expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });

    return {
      code: 200,
      message: 'success',
      data: {
        IsGuardBind: true,
        UserId: device.id,
        UserToken: deviceToken,
        RefreshToken: refreshToken,
        SessionId: connectingSession?.id ?? null,
        GuardUserId: parent.id,
        GuardUserName: parent.fullName || maskEmail(parent.email),
      },
    };
  });
}

export async function probeChildCdkey(params: { cdkey: string }) {
  const { cdkey } = params;
  if (!cdkey || !/^[0-9]{9}$/.test(cdkey.trim())) {
    rejectEnrollment(400, 'Valid 9-digit Cdkey is required', 'INVALID_CDKEY');
  }
  const cleanCode = cdkey.trim();

  // 1. Resolve parent by permanent binding code
  const [parentByCode] = await db
    .select()
    .from(parentUsers)
    .where(and(eq(parentUsers.bindingCode, cleanCode), eq(parentUsers.status, 'active')))
    .limit(1);

  if (parentByCode) {
    return {
      code: 200,
      message: 'success',
      data: {
        valid: true,
        parentEmail: maskEmail(parentByCode.email),
        parentName: parentByCode.fullName || maskEmail(parentByCode.email),
      },
    };
  }

  return rejectEnrollment(404, 'Invalid pairing code', 'INVALID_PAIRING_CODE');
}

