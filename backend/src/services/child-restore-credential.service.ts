import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { and, eq, isNull } from 'drizzle-orm';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { db } from '../db/index';
import {
  childDeviceRestoreCredentials,
  childDeviceConsents,
  childDeviceTokens,
  childDevices,
  childRestoreChallenges,
  parentConsents,
  parentUsers,
} from '../db/schema/parental-control';
import { env } from '../config/env';

const CHALLENGE_TTL_MS = 5 * 60 * 1000;
export function restoreDeviceMetadataMatches(
  device: { childName: string; deviceModel: string | null; androidDeviceId: string | null },
  metadata: { brand: string; model: string; androidDeviceId: string },
) {
  return device.childName === `${metadata.brand} ${metadata.model}`
    && device.deviceModel === metadata.model
    && device.androidDeviceId === metadata.androidDeviceId;
}

const restoreConfig = () => {
  const rpID = env.CHILD_RESTORE_RP_ID;
  const origins = env.CHILD_RESTORE_ANDROID_ORIGINS?.split(',').map((value) => value.trim()).filter(Boolean) ?? [];
  if (!rpID || !origins.length) throw Object.assign(new Error('Device recovery is not configured'), { statusCode: 503 });
  return { rpID, origins };
};

async function saveChallenge(challenge: string, purpose: 'registration' | 'authentication', deviceId?: string, parentId?: string) {
  await db.insert(childRestoreChallenges).values({
    challenge,
    purpose,
    childDeviceId: deviceId ?? null,
    parentId: parentId ?? null,
    expiresAt: new Date(Date.now() + CHALLENGE_TTL_MS),
  });
}

async function consumeChallenge(challenge: string, purpose: 'registration' | 'authentication') {
  return db.transaction(async (tx) => {
    const [record] = await tx.select().from(childRestoreChallenges)
      .where(and(eq(childRestoreChallenges.challenge, challenge), eq(childRestoreChallenges.purpose, purpose)))
      .for('update').limit(1);
    if (!record || record.usedAt || record.expiresAt.getTime() <= Date.now()) return null;
    const [used] = await tx.update(childRestoreChallenges).set({ usedAt: new Date() })
      .where(and(eq(childRestoreChallenges.id, record.id), isNull(childRestoreChallenges.usedAt)))
      .returning({ id: childRestoreChallenges.id });
    return used ? record : null;
  });
}

export async function createRestoreRegistrationOptions(deviceId: string, parentId: string, brand: string, model: string, androidDeviceId: string) {
  const { rpID } = restoreConfig();
  const device = await db.transaction(async (tx) => {
    const [parent] = await tx.select({ id: parentUsers.id }).from(parentUsers)
      .where(and(eq(parentUsers.id, parentId), eq(parentUsers.status, 'active'))).for('update').limit(1);
    if (!parent) return null;
    const [activeDevice] = await tx.select({ id: childDevices.id, childName: childDevices.childName, deviceModel: childDevices.deviceModel, androidDeviceId: childDevices.androidDeviceId })
      .from(childDevices).where(and(eq(childDevices.id, deviceId), eq(childDevices.parentId, parentId), eq(childDevices.isUnpaired, false))).for('update').limit(1);
    return activeDevice ?? null;
  });
  if (!device || !brand || !model || !androidDeviceId || !restoreDeviceMetadataMatches(device, { brand, model, androidDeviceId })) {
    throw Object.assign(new Error('Device metadata does not match the active association'), { statusCode: 403 });
  }
  const challenge = crypto.randomBytes(32).toString('base64url');
  const options = await generateRegistrationOptions({
    rpName: 'Parental Control', rpID, userName: `child-${device.id}`,
    userID: Buffer.from(device.id.replaceAll('-', ''), 'hex'), userDisplayName: device.childName,
    challenge, timeout: 60000, attestationType: 'none',
    supportedAlgorithmIDs: [-7, -257],
    authenticatorSelection: { residentKey: 'required', userVerification: 'discouraged' },
  });
  await saveChallenge(options.challenge, 'registration', device.id, parentId);
  return options;
}

export async function completeRestoreRegistration(deviceId: string, parentId: string, body: {
  response: RegistrationResponseJSON; brand: string; model: string; androidDeviceId: string;
}) {
  const { rpID, origins } = restoreConfig();
  const challenge = body.response.response?.clientDataJSON
    ? JSON.parse(Buffer.from(body.response.response.clientDataJSON, 'base64url').toString('utf8')).challenge as string
    : '';
  const record = await consumeChallenge(challenge, 'registration');
  if (!record || record.childDeviceId !== deviceId || record.parentId !== parentId) throw Object.assign(new Error('Registration challenge expired'), { statusCode: 400 });
  const verified = await verifyRegistrationResponse({ response: body.response, expectedChallenge: challenge, expectedOrigin: origins, expectedRPID: rpID, requireUserVerification: false });
  if (!verified.verified) throw Object.assign(new Error('Restore credential verification failed'), { statusCode: 400 });
  const credential = verified.registrationInfo.credential;
  await db.transaction(async (tx) => {
    const [parent] = await tx.select({ id: parentUsers.id }).from(parentUsers)
      .where(and(eq(parentUsers.id, parentId), eq(parentUsers.status, 'active'))).for('update').limit(1);
    if (!parent) throw Object.assign(new Error('Parent association is no longer active'), { statusCode: 403 });
    const [device] = await tx.select({ id: childDevices.id, parentId: childDevices.parentId, childName: childDevices.childName, deviceModel: childDevices.deviceModel, androidDeviceId: childDevices.androidDeviceId })
      .from(childDevices).where(and(eq(childDevices.id, deviceId), eq(childDevices.parentId, parentId), eq(childDevices.isUnpaired, false))).for('update').limit(1);
    if (!device || !restoreDeviceMetadataMatches(device, body)) throw Object.assign(new Error('Device association or metadata changed'), { statusCode: 403 });
    await tx.insert(childDeviceRestoreCredentials).values({
      childDeviceId: deviceId, parentId, credentialId: credential.id,
      userHandle: Buffer.from(deviceId.replaceAll('-', ''), 'hex').toString('base64url'),
      publicKey: Buffer.from(credential.publicKey).toString('base64'), signatureCounter: credential.counter,
      transports: credential.transports ?? [], deviceBrand: body.brand, deviceModel: body.model,
      androidDeviceId: body.androidDeviceId,
    });
  });
  return { registered: true };
}

export async function createRestoreAuthenticationOptions() {
  const { rpID } = restoreConfig();
  const options = await generateAuthenticationOptions({ rpID, timeout: 60000, userVerification: 'discouraged', allowCredentials: [] });
  await saveChallenge(options.challenge, 'authentication');
  return options;
}

export async function completeRestoreAuthentication(body: {
  response: AuthenticationResponseJSON; brand: string; model: string; androidDeviceId: string;
}) {
  const { rpID, origins } = restoreConfig();
  const challenge = body.response.response?.clientDataJSON
    ? JSON.parse(Buffer.from(body.response.response.clientDataJSON, 'base64url').toString('utf8')).challenge as string
    : '';
  const challengeRecord = await consumeChallenge(challenge, 'authentication');
  if (!challengeRecord) throw Object.assign(new Error('Authentication challenge expired'), { statusCode: 401 });
  const credentialId = body.response.id;
  const [credential] = await db.select().from(childDeviceRestoreCredentials)
    .where(and(eq(childDeviceRestoreCredentials.credentialId, credentialId), eq(childDeviceRestoreCredentials.isRevoked, false))).limit(1);
  if (!credential || body.response.response.userHandle !== credential.userHandle || credential.deviceBrand !== body.brand || credential.deviceModel !== body.model || credential.androidDeviceId !== body.androidDeviceId) {
    throw Object.assign(new Error('This device could not be verified'), { statusCode: 401 });
  }
  const verified = await verifyAuthenticationResponse({
    response: body.response, expectedChallenge: challenge, expectedOrigin: origins, expectedRPID: rpID,
    requireUserVerification: false,
    credential: { id: credential.credentialId, publicKey: new Uint8Array(Buffer.from(credential.publicKey, 'base64')), counter: credential.signatureCounter, transports: credential.transports as any },
  });
  if (!verified.verified) throw Object.assign(new Error('Device proof was rejected'), { statusCode: 401 });

  return db.transaction(async (tx) => {
    const [parent] = await tx.select({ status: parentUsers.status }).from(parentUsers)
      .where(and(eq(parentUsers.id, credential.parentId), eq(parentUsers.status, 'active'))).for('update').limit(1);
    if (!parent) throw Object.assign(new Error('Parent account is no longer active'), { statusCode: 401 });
    const [device] = await tx.select().from(childDevices)
      .where(and(eq(childDevices.id, credential.childDeviceId), eq(childDevices.parentId, credential.parentId), eq(childDevices.isUnpaired, false)))
      .for('update').limit(1);
    const [activeCredential] = await tx.select().from(childDeviceRestoreCredentials)
      .where(and(eq(childDeviceRestoreCredentials.id, credential.id), eq(childDeviceRestoreCredentials.isRevoked, false)))
      .for('update').limit(1);
    if (!device || !activeCredential || activeCredential.childDeviceId !== device.id || activeCredential.parentId !== device.parentId
      || activeCredential.signatureCounter !== credential.signatureCounter || !restoreDeviceMetadataMatches(device, body)) {
      throw Object.assign(new Error('Device association or restore credential is no longer active'), { statusCode: 401 });
    }
    const [parentConsent] = await tx.select({ id: parentConsents.id }).from(parentConsents)
      .where(and(eq(parentConsents.parentId, credential.parentId), eq(parentConsents.consentType, 'parental_supervision'), eq(parentConsents.policyVersion, 'v1.0'))).limit(1);
    const [childConsent] = await tx.select({ policyVersion: childDeviceConsents.policyVersion, consentedAt: childDeviceConsents.consentedAt }).from(childDeviceConsents)
      .where(and(eq(childDeviceConsents.childDeviceId, device.id), eq(childDeviceConsents.policyVersion, 'v1.0'))).limit(1);
    if (!parentConsent || !childConsent) throw Object.assign(new Error('Required parent and child consent is not recorded'), { statusCode: 403 });
    const now = new Date();
    const jti = crypto.randomUUID();
    const deviceToken = jwt.sign({ deviceId: device.id, parentId: device.parentId, role: 'child', jti }, env.JWT_ACCESS_SECRET, { expiresIn: '1h' });
    const refreshToken = crypto.randomBytes(32).toString('hex');
    await tx.update(childDeviceTokens).set({ isRevoked: true, revokedAt: now, revocationReason: 'secure_device_recovery' })
      .where(and(eq(childDeviceTokens.deviceId, device.id), eq(childDeviceTokens.isRevoked, false)));
    await tx.insert(childDeviceTokens).values({ deviceId: device.id, parentId: device.parentId, refreshTokenHash: crypto.createHash('sha256').update(refreshToken).digest('hex'), currentJti: jti, expiresAt: new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000) });
    await tx.update(childDeviceRestoreCredentials).set({ signatureCounter: verified.authenticationInfo.newCounter, lastUsedAt: now })
      .where(eq(childDeviceRestoreCredentials.id, credential.id));
    await tx.update(childDevices).set({ lastSeenAt: now }).where(eq(childDevices.id, device.id));
    return {
      restored: true, state: 'authenticated', deviceId: device.id, parentId: device.parentId,
      childName: device.childName, setupStep: device.setupStep, deviceToken, refreshToken,
      consentVerified: true, policyVersion: childConsent.policyVersion, consentedAt: childConsent.consentedAt.toISOString(),
    };
  });
}
