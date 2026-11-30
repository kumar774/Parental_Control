import crypto from 'node:crypto';
import pg from 'pg';
import { drizzle } from 'drizzle-orm/node-postgres';
import * as schema from '../../../src/db/schema/index';

const { Pool } = pg;

export const PREFLIGHT_SYMBOL = Symbol.for('parental-control.real-postgres.preflight');

export const FORBIDDEN_DATABASES = new Set([
  'parental_control_db',
  'parental_control_admin_db',
  'parental_control_prod_db',
  'postgres',
  'template0',
  'template1',
]);

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|::1|\[::1\])$/;
const DISPOSABLE_DB_NAME_RE = /^[a-z][a-z0-9_]{2,62}_test$/i;

export type E2eRoleName =
  | 'parental_admin'
  | 'parental_audit_archive'
  | 'parental_audit_attestation'
  | 'parental_migrator';

export interface ValidatedDatabaseUrl {
  url: URL;
  dbName: string;
  port: number;
  username: string;
  hostname: string;
}

export interface VerifiedTestDbTarget {
  dbName: string;
  port: number;
  currentUser: string;
  serverId: string;
  databaseOwner: string;
  databaseComment: string;
  runId: string;
}

export interface E2eDbHandle extends VerifiedTestDbTarget {
  pool: pg.Pool;
  db: ReturnType<typeof drizzle<typeof schema>>;
}

export interface RolePoolHandle {
  pool: pg.Pool;
  roleName: E2eRoleName;
  dbName: string;
  port: number;
  currentUser: string;
}

export interface SecondaryDisposableDb {
  dbName: string;
  databaseUrl: string;
  port: number;
  runId: string;
  envOverrides: Record<string, string>;
}

const trackedPools = new Set<pg.Pool>();
let primaryHandle: E2eDbHandle | null = null;

function readPreflightSymbol(): string | undefined {
  return (process as NodeJS.Process & { [key: symbol]: string | undefined })[PREFLIGHT_SYMBOL];
}

export function validateTestDatabaseUrl(rawUrl: string | undefined): ValidatedDatabaseUrl {
  if (!rawUrl || typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new Error('[E2E DB Guard] DATABASE_URL is required and cannot be empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('[E2E DB Guard] DATABASE_URL is malformed.');
  }

  if (parsed.protocol !== 'postgres:' && parsed.protocol !== 'postgresql:') {
    throw new Error(`[E2E DB Guard] Unsupported protocol '${parsed.protocol}'. Expected postgres: or postgresql:.`);
  }

  if (!LOOPBACK_HOST_RE.test(parsed.hostname)) {
    throw new Error(
      `[E2E DB Guard] Non-loopback host '${parsed.hostname}' is forbidden. Only loopback targets are permitted.`
    );
  }

  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!dbName) {
    throw new Error('[E2E DB Guard] DATABASE_URL must specify a target database name.');
  }

  if (FORBIDDEN_DATABASES.has(dbName.toLowerCase())) {
    throw new Error(
      `[E2E DB Guard] Forbidden/protected database '${dbName}' rejected. E2E tests must use a disposable *_test database.`
    );
  }

  if (!DISPOSABLE_DB_NAME_RE.test(dbName)) {
    throw new Error(
      `[E2E DB Guard] Database '${dbName}' rejected: disposable test databases must match /^[a-z][a-z0-9_]{2,62}_test$/i.`
    );
  }

  const port = Number(parsed.port || 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`[E2E DB Guard] Invalid port in DATABASE_URL: '${parsed.port}'.`);
  }

  return {
    url: parsed,
    dbName,
    port,
    username: decodeURIComponent(parsed.username),
    hostname: parsed.hostname,
  };
}

export async function assertDisposableTestDbTarget(
  pool: pg.Pool,
  expectedRunId: string | undefined = process.env.AUTH001_TEST_DATABASE_RUN_ID
): Promise<VerifiedTestDbTarget> {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('[E2E DB Guard] NODE_ENV must be set to "test".');
  }

  if (!expectedRunId || !UUID_V4_RE.test(expectedRunId)) {
    throw new Error('[E2E DB Guard] AUTH001_TEST_DATABASE_RUN_ID must be a valid UUID v4.');
  }

  const preflightRunId = readPreflightSymbol();
  if (preflightRunId !== expectedRunId) {
    throw new Error(
      '[E2E DB Guard] Real-postgres preflight marker is missing or mismatched. Run with preflight-entry.mjs.'
    );
  }

  const client = await pool.connect();
  try {
    const res = await client.query<{
      db_name: string;
      current_user: string;
      port: number;
      server_id: string;
      database_owner: string;
      database_comment: string | null;
    }>(`
      SELECT current_database() AS db_name,
             CURRENT_USER AS current_user,
             inet_server_port() AS port,
             (SELECT system_identifier::text FROM pg_control_system()) AS server_id,
             (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) AS database_owner,
             (SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()) AS database_comment
    `);

    const row = res.rows[0];
    if (!row) {
      throw new Error('[E2E DB Guard] Failed to inspect connected PostgreSQL database identity.');
    }

    if (FORBIDDEN_DATABASES.has(row.db_name.toLowerCase())) {
      throw new Error(`[E2E DB Guard] Safety Violation: Connected to protected database '${row.db_name}'.`);
    }

    if (!DISPOSABLE_DB_NAME_RE.test(row.db_name)) {
      throw new Error(`[E2E DB Guard] Connected database '${row.db_name}' is not a disposable *_test database.`);
    }

    const expectedComment = `codex-test-run:${expectedRunId}`;
    if (row.database_comment !== expectedComment) {
      throw new Error(
        `[E2E DB Guard] Database '${row.db_name}' lacks expected run marker '${expectedComment}' (got '${row.database_comment ?? ''}').`
      );
    }

    const expectedDbName = process.env.AUTH001_TEST_DATABASE_NAME;
    if (expectedDbName && row.db_name !== expectedDbName) {
      throw new Error(`[E2E DB Guard] Connected database '${row.db_name}' != expected '${expectedDbName}'.`);
    }

    const expectedPort = process.env.AUTH001_TEST_DATABASE_PORT;
    if (expectedPort && Number(row.port) !== Number(expectedPort)) {
      throw new Error(`[E2E DB Guard] Connected port ${row.port} != expected ${expectedPort}.`);
    }

    const expectedServerId = process.env.AUTH001_TEST_SERVER_ID;
    if (expectedServerId && String(row.server_id) !== expectedServerId) {
      throw new Error('[E2E DB Guard] Connected PostgreSQL system_identifier mismatch.');
    }

    const protectedCheck = await client.query<{ datname: string }>(
      `
      SELECT datname
      FROM pg_database
      WHERE lower(datname) = ANY($1::text[])
        AND has_database_privilege(current_user, datname, 'CONNECT')
      LIMIT 1
      `,
      [[...FORBIDDEN_DATABASES]]
    );
    const forbiddenRow = protectedCheck.rows[0];
    if (forbiddenRow) {
      throw new Error(
        `[E2E DB Guard] Current role '${row.current_user}' has CONNECT privilege on protected database '${forbiddenRow.datname}'.`
      );
    }

    return {
      dbName: row.db_name,
      port: Number(row.port),
      currentUser: row.current_user,
      serverId: String(row.server_id),
      databaseOwner: row.database_owner,
      databaseComment: row.database_comment,
      runId: expectedRunId,
    };
  } finally {
    client.release();
  }
}

export async function createVerifiedTestPool(connectionString: string | undefined = process.env.DATABASE_URL): Promise<pg.Pool> {
  const validated = validateTestDatabaseUrl(connectionString);
  const pool = new Pool({
    connectionString: validated.url.toString(),
    max: 10,
    idleTimeoutMillis: 10000,
    connectionTimeoutMillis: 15000,
  });

  try {
    await assertDisposableTestDbTarget(pool);
    trackedPools.add(pool);
    return pool;
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
}

export async function getE2eDb(): Promise<E2eDbHandle> {
  if (primaryHandle) {
    await assertDisposableTestDbTarget(primaryHandle.pool);
    return primaryHandle;
  }

  const pool = await createVerifiedTestPool(process.env.DATABASE_URL);
  const identity = await assertDisposableTestDbTarget(pool);
  const db = drizzle(pool, { schema });
  primaryHandle = {
    pool,
    db,
    ...identity,
  };
  return primaryHandle;
}

export async function getRolePool(roleName: E2eRoleName): Promise<RolePoolHandle> {
  const validated = validateTestDatabaseUrl(process.env.DATABASE_URL);
  const runId = process.env.AUTH001_TEST_DATABASE_RUN_ID;
  const expectedOwner = process.env.AUTH001_TEST_DATABASE_OWNER;

  let rolePassword = '';
  if (roleName === 'parental_admin') {
    rolePassword = process.env.AUTH001_ADMIN_ROLE_PASSWORD ?? '';
  } else if (roleName === 'parental_audit_archive') {
    rolePassword = process.env.AUTH001_ARCHIVE_ROLE_PASSWORD ?? '';
  } else if (roleName === 'parental_audit_attestation') {
    rolePassword = process.env.AUTH001_ATTESTATION_ROLE_PASSWORD ?? '';
  } else if (roleName === 'parental_migrator') {
    rolePassword = process.env.E2E_MIGRATOR_ROLE_PASSWORD ?? '';
  }

  if (!rolePassword) {
    throw new Error(`[E2E DB Guard] Missing runtime password env var for role '${roleName}'.`);
  }

  const roleUrl = new URL(validated.url.toString());
  roleUrl.username = roleName;
  roleUrl.password = rolePassword;

  const pool = new Pool({
    connectionString: roleUrl.toString(),
    max: 3,
    idleTimeoutMillis: 5000,
    connectionTimeoutMillis: 10000,
  });

  try {
    const identity = await assertDisposableTestDbTarget(pool, runId);
    if (identity.currentUser !== roleName) {
      throw new Error(`[E2E DB Guard] Role mismatch: expected '${roleName}', got '${identity.currentUser}'.`);
    }
    if (expectedOwner && identity.databaseOwner !== expectedOwner) {
      throw new Error(`[E2E DB Guard] Database owner mismatch for role '${roleName}'.`);
    }

    trackedPools.add(pool);
    return {
      pool,
      roleName,
      dbName: identity.dbName,
      port: identity.port,
      currentUser: identity.currentUser,
    };
  } catch (err) {
    await pool.end().catch(() => {});
    throw err;
  }
}

export async function createSecondaryDisposableDb(label: string): Promise<SecondaryDisposableDb> {
  const handle = await getE2eDb();
  const cleanLabel = label
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 18) || 'mig';
  const runPrefix = handle.runId.replaceAll('-', '').slice(0, 8);
  const randSuffix = crypto.randomBytes(3).toString('hex');
  const dbName = `e2e_sec_${runPrefix}_${cleanLabel}_${randSuffix}_test`;

  if (!DISPOSABLE_DB_NAME_RE.test(dbName) || FORBIDDEN_DATABASES.has(dbName.toLowerCase())) {
    throw new Error(`[E2E DB Guard] Generated invalid secondary database name '${dbName}'.`);
  }

  const validatedPrimary = validateTestDatabaseUrl(process.env.DATABASE_URL);
  const owner = handle.databaseOwner;
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(owner)) {
    throw new Error(`[E2E DB Guard] Invalid owner identifier '${owner}'.`);
  }

  const client = await handle.pool.connect();
  try {
    await client.query(`CREATE DATABASE "${dbName}" OWNER "${owner}" TEMPLATE template0;`);
    await client.query(`COMMENT ON DATABASE "${dbName}" IS 'codex-test-run:${handle.runId}';`);
  } finally {
    client.release();
  }

  const secondaryUrl = new URL(validatedPrimary.url.toString());
  secondaryUrl.pathname = `/${dbName}`;
  const databaseUrl = secondaryUrl.toString();

  const secPool = new Pool({
    connectionString: databaseUrl,
    max: 1,
    connectionTimeoutMillis: 10000,
  });
  try {
    const secClient = await secPool.connect();
    try {
      await secClient.query('ALTER SCHEMA public OWNER TO parental_migrator;');
      await secClient.query('GRANT CREATE ON SCHEMA public TO parental_migrator;');
    } finally {
      secClient.release();
    }
  } finally {
    await secPool.end().catch(() => {});
  }

  const envOverrides: Record<string, string> = {
    NODE_ENV: 'test',
    DATABASE_URL: databaseUrl,
    AUTH001_TEST_DATABASE_NAME: dbName,
    AUTH001_TEST_DATABASE_PORT: String(handle.port),
    AUTH001_TEST_DATABASE_ROLE: handle.currentUser,
    AUTH001_TEST_MIGRATOR_ROLE: process.env.AUTH001_TEST_MIGRATOR_ROLE || 'parental_migrator',
    AUTH001_TEST_DATABASE_OWNER: owner,
    AUTH001_TEST_DATABASE_RUN_ID: handle.runId,
    AUTH001_TEST_SERVER_ID: handle.serverId,
  };

  return {
    dbName,
    databaseUrl,
    port: handle.port,
    runId: handle.runId,
    envOverrides,
  };
}

export async function dropSecondaryDisposableDb(dbName: string): Promise<void> {
  if (!DISPOSABLE_DB_NAME_RE.test(dbName) || FORBIDDEN_DATABASES.has(dbName.toLowerCase())) {
    throw new Error(`[E2E DB Guard] Refusing to drop non-disposable database '${dbName}'.`);
  }

  const handle = await getE2eDb();
  if (dbName === handle.dbName) {
    throw new Error('[E2E DB Guard] Refusing to drop the primary active test database from a test case.');
  }

  const client = await handle.pool.connect();
  try {
    const commentRes = await client.query<{ comment: string | null }>(
      `SELECT shobj_description(oid, 'pg_database') AS comment FROM pg_database WHERE datname = $1`,
      [dbName]
    );
    const comment = commentRes.rows[0]?.comment;
    if (comment !== undefined && comment !== `codex-test-run:${handle.runId}`) {
      throw new Error(
        `[E2E DB Guard] Refusing to drop '${dbName}': run marker mismatch ('${comment ?? ''}').`
      );
    }

    await client.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName]
    );
    await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE);`);
  } finally {
    client.release();
  }
}

export async function resetDisposableTestData(options?: { includeAdminTables?: boolean }): Promise<void> {
  const handle = await getE2eDb();
  await assertDisposableTestDbTarget(handle.pool);

  const tables = [
    'child_device_tokens',
    'pairing_sessions',
    'child_devices',
    'parent_consents',
    'parent_refresh_tokens',
    'parent_verification_tokens',
    'parent_rate_limits',
    'users',
    'system_smtp_settings',
  ];

  if (options?.includeAdminTables) {
    tables.push(
      'admin_audit_archive_verifications',
      'admin_control_audit_logs',
      'admin_identifier_rate_limits',
      'admin_mfa_challenges',
      'admin_mfa',
      'admin_password_resets',
      'admin_recovery_codes',
      'admin_sessions',
      'admin_users'
    );
  }

  const client = await handle.pool.connect();
  try {
    await client.query(`TRUNCATE TABLE ${tables.map((t) => `"public"."${t}"`).join(', ')} RESTART IDENTITY CASCADE;`);
  } finally {
    client.release();
  }
}

export async function closeAllHarnessPools(): Promise<void> {
  const pools = [...trackedPools];
  trackedPools.clear();
  primaryHandle = null;

  await Promise.allSettled(pools.map((p) => p.end().catch(() => {})));

  try {
    const dbMod = await import('../../../src/db/index');
    await dbMod.pool.end().catch(() => {});
  } catch {
    // src/db/index may not have been imported in DB-only tests
  }
}
