import crypto from 'node:crypto';
import type { FastifyInstance, InjectOptions, LightMyRequestResponse } from 'fastify';
import {
  assertDisposableTestDbTarget,
  closeAllHarnessPools,
  getE2eDb,
  resetDisposableTestData,
  validateTestDatabaseUrl,
} from './db';

if (process.env.NODE_ENV !== 'test') {
  throw new Error('[E2E App Harness] NODE_ENV must be set to "test" before loading app harness.');
}
validateTestDatabaseUrl(process.env.DATABASE_URL);

export interface CapturedEmail {
  to: string;
  subject: string;
  bodyText: string;
  otpCode: string | null;
  receivedAt: string;
  source: 'transport' | 'emailService';
}

export interface EmailCapture {
  getLatestOtp(email: string, subjectIncludes?: string): string | null;
  requireLatestOtp(email: string, subjectIncludes?: string): string;
  getAllEmails(email?: string): CapturedEmail[];
  clear(): void;
  enable(): void;
  disable(): void;
}

export interface JsonHttpResponse<T = Record<string, unknown>> {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: T;
  rawText: string;
}

export interface RegisteredParent {
  id: string;
  email: string;
  password: string;
  fullName: string;
  requiresEmailVerification: boolean;
  verificationEmailSent: boolean;
}

export interface VerifiedParentActor {
  id: string;
  email: string;
  password: string;
  fullName: string;
  accessToken: string;
  refreshToken: string;
  bearerHeaders: { authorization: string };
}

export interface PairedChildActor {
  sn: string;
  deviceId: string;
  sessionId: string;
  parentId: string;
  deviceToken: string;
  refreshToken: string;
  bearerHeaders: { authorization: string };
  activateStatus: number;
  ackStatus: number | null;
}

export interface TestAppOptions {
  listen?: boolean;
}

export interface TestAppHandle {
  app: FastifyInstance;
  baseUrl: string | null;
  emailCapture: EmailCapture;
  inject(opts: InjectOptions | string): Promise<LightMyRequestResponse>;
  injectJson<T = Record<string, unknown>>(
    method: InjectOptions['method'],
    url: string,
    payload?: unknown,
    headers?: Record<string, string>
  ): Promise<JsonHttpResponse<T>>;
  fetchJson<T = Record<string, unknown>>(
    path: string,
    init?: RequestInit
  ): Promise<JsonHttpResponse<T>>;
  registerParent(opts?: {
    email?: string;
    password?: string;
    fullName?: string;
  }): Promise<RegisteredParent>;
  verifyParentEmail(
    email: string,
    otpCode?: string
  ): Promise<JsonHttpResponse<Record<string, unknown>>>;
  loginParent(
    email: string,
    password: string
  ): Promise<{
    status: number;
    body: Record<string, unknown>;
    accessToken: string;
    refreshToken: string;
    bearerHeaders: { authorization: string };
  }>;
  registerAndVerifyParent(opts?: {
    email?: string;
    password?: string;
    fullName?: string;
  }): Promise<VerifiedParentActor>;
  grantParentConsent(
    accessToken: string,
    policyVersion?: string
  ): Promise<JsonHttpResponse<Record<string, unknown>>>;
  getBindCode(accessToken: string): Promise<{
    status: number;
    bindCode: string;
    sessionId: string;
    body: Record<string, unknown>;
  }>;
  pairChildActor(opts: {
    accessToken: string;
    bindCode: string;
    sn?: string;
    model?: string;
    brand?: string;
    mac?: string;
    ack?: boolean;
  }): Promise<PairedChildActor>;
  reset(options?: { resetDb?: boolean; includeAdminTables?: boolean }): Promise<void>;
  close(options?: { closePools?: boolean }): Promise<void>;
}

function extractOtp(text: string): string | null {
  const match = text.match(/\b(\d{6})\b/);
  return match?.[1] ?? null;
}

function parseJsonSafe<T>(rawText: string): T {
  if (!rawText) {
    return {} as T;
  }
  try {
    return JSON.parse(rawText) as T;
  } catch {
    return { rawText } as unknown as T;
  }
}

export async function createTestApp(options: TestAppOptions = {}): Promise<TestAppHandle> {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('[E2E App Harness] NODE_ENV must be "test".');
  }
  validateTestDatabaseUrl(process.env.DATABASE_URL);

  const dbHandle = await getE2eDb();
  await assertDisposableTestDbTarget(dbHandle.pool);

  const [
    { buildApp },
    emailStatusMod,
    emailServiceMod,
    rateLimiterMod,
    googleAuthMod,
  ] = await Promise.all([
    import('../../../src/app'),
    import('../../../src/routes/parent/email-status'),
    import('../../../src/services/email/index'),
    import('../../../src/middleware/parent-rate-limiter'),
    import('../../../src/services/google-auth.service'),
  ]);

  const outbox: CapturedEmail[] = [];

  const installCapture = (): void => {
    emailStatusMod.setEmailConfiguredOverrideForTest(null);
    emailStatusMod.setEmailTransport({
      async sendVerificationEmail(to: string, subject: string, bodyText: string, otpCode: string) {
        outbox.push({
          to: to.toLowerCase().trim(),
          subject,
          bodyText,
          otpCode: otpCode || extractOtp(bodyText),
          receivedAt: new Date().toISOString(),
          source: 'transport',
        });
        return { delivered: true };
      },
    });
    emailServiceMod.emailService.setTestConfigured(true);
    emailServiceMod.emailService.setTestProvider({
      name: 'e2e-capture',
      async sendEmail(message) {
        const bodyText = message.text || message.html || '';
        outbox.push({
          to: message.to.toLowerCase().trim(),
          subject: message.subject,
          bodyText,
          otpCode: extractOtp(bodyText),
          receivedAt: new Date().toISOString(),
          source: 'emailService',
        });
        return { delivered: true };
      },
      async verifyConnection() {
        return { ok: true };
      },
    });
  };

  const disableCapture = (): void => {
    emailStatusMod.setEmailConfiguredOverrideForTest(null);
    emailStatusMod.setEmailTransport(null);
    emailStatusMod.resetDispatchedOtpForTest();
    emailServiceMod.emailService.resetForTest();
  };

  installCapture();

  const emailCapture: EmailCapture = {
    getLatestOtp(email: string, subjectIncludes?: string): string | null {
      const target = email.toLowerCase().trim();
      for (let i = outbox.length - 1; i >= 0; i--) {
        const entry = outbox[i];
        if (!entry || entry.to !== target) continue;
        if (subjectIncludes && !entry.subject.toLowerCase().includes(subjectIncludes.toLowerCase())) {
          continue;
        }
        if (entry.otpCode) return entry.otpCode;
      }
      return null;
    },
    requireLatestOtp(email: string, subjectIncludes?: string): string {
      const otp = this.getLatestOtp(email, subjectIncludes);
      if (!otp) {
        throw new Error(
          `[E2E EmailCapture] No OTP captured for '${email}'${subjectIncludes ? ` matching '${subjectIncludes}'` : ''}.`
        );
      }
      return otp;
    },
    getAllEmails(email?: string): CapturedEmail[] {
      if (!email) return [...outbox];
      const target = email.toLowerCase().trim();
      return outbox.filter((entry) => entry.to === target);
    },
    clear(): void {
      outbox.length = 0;
    },
    enable(): void {
      installCapture();
    },
    disable(): void {
      disableCapture();
    },
  };

  const app = await buildApp();
  await app.ready();

  let baseUrl: string | null = null;
  if (options.listen) {
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = address;
  }

  async function injectJson<T = Record<string, unknown>>(
    method: InjectOptions['method'],
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {}
  ): Promise<JsonHttpResponse<T>> {
    const response = await app.inject({
      method,
      url,
      headers: {
        ...(payload !== undefined ? { 'content-type': 'application/json' } : {}),
        ...headers,
      },
      payload: payload !== undefined ? JSON.stringify(payload) : undefined,
    });

    const rawText = response.body;
    return {
      status: response.statusCode,
      headers: response.headers as Record<string, string | string[] | undefined>,
      body: parseJsonSafe<T>(rawText),
      rawText,
    };
  }

  async function fetchJson<T = Record<string, unknown>>(
    reqPath: string,
    init: RequestInit = {}
  ): Promise<JsonHttpResponse<T>> {
    if (!baseUrl) {
      throw new Error('[E2E App Harness] fetchJson requires createTestApp({ listen: true }).');
    }
    const targetUrl = reqPath.startsWith('http://') || reqPath.startsWith('https://')
      ? reqPath
      : `${baseUrl}${reqPath.startsWith('/') ? '' : '/'}${reqPath}`;
    const res = await fetch(targetUrl, init);
    const rawText = await res.text();
    const headers: Record<string, string> = {};
    res.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    return {
      status: res.status,
      headers,
      body: parseJsonSafe<T>(rawText),
      rawText,
    };
  }

  async function registerParent(opts?: {
    email?: string;
    password?: string;
    fullName?: string;
  }): Promise<RegisteredParent> {
    const suffix = crypto.randomBytes(5).toString('hex');
    const email = (opts?.email ?? `parent_${suffix}@example.test`).toLowerCase().trim();
    const password = opts?.password ?? `E2ePass!${crypto.randomBytes(6).toString('hex')}Aa9`;
    const fullName = opts?.fullName ?? `Test Parent ${suffix}`;

    const res = await injectJson<{
      user?: { id?: string; email?: string; fullName?: string };
      requiresEmailVerification?: boolean;
      verificationEmailSent?: boolean;
      message?: string;
    }>('POST', '/api/v1/auth/register', { email, password, fullName });

    if (res.status !== 201 || !res.body.user?.id) {
      throw new Error(
        `[E2E Actor] registerParent failed (${res.status}): ${res.rawText}`
      );
    }

    return {
      id: res.body.user.id,
      email: res.body.user.email ?? email,
      password,
      fullName: res.body.user.fullName ?? fullName,
      requiresEmailVerification: Boolean(res.body.requiresEmailVerification),
      verificationEmailSent: Boolean(res.body.verificationEmailSent),
    };
  }

  async function verifyParentEmail(
    email: string,
    otpCode?: string
  ): Promise<JsonHttpResponse<Record<string, unknown>>> {
    const code = otpCode ?? emailCapture.requireLatestOtp(email);
    return injectJson('POST', '/api/v1/auth/verify-email', {
      email,
      otpCode: code,
    });
  }

  async function loginParent(email: string, password: string) {
    const res = await injectJson<{
      accessToken?: string;
      refreshToken?: string;
      user?: { id?: string; email?: string; fullName?: string };
    }>('POST', '/api/v1/auth/login', { email, password });

    if (res.status !== 200 || !res.body.accessToken || !res.body.refreshToken) {
      throw new Error(
        `[E2E Actor] loginParent failed (${res.status}): ${res.rawText}`
      );
    }

    return {
      status: res.status,
      body: res.body as Record<string, unknown>,
      accessToken: res.body.accessToken,
      refreshToken: res.body.refreshToken,
      bearerHeaders: { authorization: `Bearer ${res.body.accessToken}` },
    };
  }

  async function registerAndVerifyParent(opts?: {
    email?: string;
    password?: string;
    fullName?: string;
  }): Promise<VerifiedParentActor> {
    const reg = await registerParent(opts);
    if (reg.requiresEmailVerification) {
      const verifyRes = await verifyParentEmail(reg.email);
      if (verifyRes.status !== 200) {
        throw new Error(
          `[E2E Actor] verifyParentEmail failed (${verifyRes.status}): ${verifyRes.rawText}`
        );
      }
    }
    const login = await loginParent(reg.email, reg.password);
    return {
      id: reg.id,
      email: reg.email,
      password: reg.password,
      fullName: reg.fullName,
      accessToken: login.accessToken,
      refreshToken: login.refreshToken,
      bearerHeaders: login.bearerHeaders,
    };
  }

  async function grantParentConsent(accessToken: string, policyVersion = 'v1.0') {
    return injectJson(
      'POST',
      '/api/v1/parent/consent',
      { consentType: 'parental_supervision', policyVersion },
      { authorization: `Bearer ${accessToken}` }
    );
  }

  async function getBindCode(accessToken: string) {
    const res = await injectJson<{
      code?: number;
      data?: { bindCode?: string; code?: string; sessionId?: string };
    }>('GET', '/api/v1/devices/guards/bind-code', undefined, {
      authorization: `Bearer ${accessToken}`,
    });

    const bindCode = res.body.data?.bindCode ?? res.body.data?.code ?? '';
    const sessionId = res.body.data?.sessionId ?? '';
    if (res.status !== 200 || !bindCode || !sessionId) {
      throw new Error(
        `[E2E Actor] getBindCode failed (${res.status}): ${res.rawText}`
      );
    }

    return {
      status: res.status,
      bindCode,
      sessionId,
      body: res.body as Record<string, unknown>,
    };
  }

  async function pairChildActor(opts: {
    accessToken: string;
    bindCode: string;
    sn?: string;
    model?: string;
    brand?: string;
    mac?: string;
    ack?: boolean;
  }): Promise<PairedChildActor> {
    const sn = opts.sn ?? crypto.randomBytes(8).toString('hex');
    const model = opts.model ?? 'Pixel-Test';
    const brand = opts.brand ?? 'TestBrand';
    const mac = opts.mac ?? '02:00:00:00:00:01';

    const activateRes = await injectJson<{
      code?: number;
      data?: {
        isBound?: boolean;
        token?: string;
        refreshToken?: string;
        parentId?: string;
        childDeviceId?: string;
        sessionId?: string;
      };
    }>('POST', '/api/v1/child/systems/active', {
      SN: sn,
      Cdkey: opts.bindCode,
      Brand: brand,
      Model: model,
      MAC: mac,
    });

    const data = activateRes.body.data;
    if (
      activateRes.status !== 200 ||
      !data?.token ||
      !data.refreshToken ||
      !data.childDeviceId ||
      !data.sessionId ||
      !data.parentId
    ) {
      throw new Error(
        `[E2E Actor] pairChildActor activation failed (${activateRes.status}): ${activateRes.rawText}`
      );
    }

    let ackStatus: number | null = null;
    if (opts.ack !== false) {
      const ackRes = await injectJson(
        'POST',
        '/api/v1/child/setup/ack',
        { sessionId: data.sessionId },
        { authorization: `Bearer ${data.token}` }
      );
      ackStatus = ackRes.status;
      if (ackRes.status !== 200) {
        throw new Error(
          `[E2E Actor] pairChildActor ack failed (${ackRes.status}): ${ackRes.rawText}`
        );
      }
    }

    return {
      sn,
      deviceId: data.childDeviceId,
      sessionId: data.sessionId,
      parentId: data.parentId,
      deviceToken: data.token,
      refreshToken: data.refreshToken,
      bearerHeaders: { authorization: `Bearer ${data.token}` },
      activateStatus: activateRes.status,
      ackStatus,
    };
  }

  async function reset(resetOpts?: { resetDb?: boolean; includeAdminTables?: boolean }): Promise<void> {
    emailCapture.clear();
    rateLimiterMod.setForceProductionModeForTest(null);
    googleAuthMod.setGoogleTokenVerifierForTest(null);
    installCapture();
    await rateLimiterMod.resetParentRateLimitsForTest();
    if (resetOpts?.resetDb !== false) {
      await resetDisposableTestData({ includeAdminTables: resetOpts?.includeAdminTables });
    }
  }

  async function close(closeOpts?: { closePools?: boolean }): Promise<void> {
    disableCapture();
    rateLimiterMod.setForceProductionModeForTest(null);
    googleAuthMod.setGoogleTokenVerifierForTest(null);
    await app.close().catch(() => {});
    if (closeOpts?.closePools !== false) {
      await closeAllHarnessPools();
    }
  }

  return {
    app,
    baseUrl,
    emailCapture,
    inject: (opts) => app.inject(opts),
    injectJson,
    fetchJson,
    registerParent,
    verifyParentEmail,
    loginParent,
    registerAndVerifyParent,
    grantParentConsent,
    getBindCode,
    pairChildActor,
    reset,
    close,
  };
}
