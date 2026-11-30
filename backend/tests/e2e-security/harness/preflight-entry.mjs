import pg from 'pg';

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
const IDENTIFIER_RE = /^[a-z_][a-z0-9_]{0,62}$/;
const DB_NAME_RE = /^[a-z][a-z0-9_]{2,62}$/;
const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|::1|\[::1\])$/;

export function validateExplicitTestTarget(env = process.env) {
  if (env.NODE_ENV !== 'test') {
    throw new Error('[E2E Preflight] NODE_ENV must be explicitly set to test.');
  }

  const required = [
    'DATABASE_URL',
    'AUTH001_TEST_DATABASE_NAME',
    'AUTH001_TEST_DATABASE_PORT',
    'AUTH001_TEST_DATABASE_ROLE',
    'AUTH001_TEST_MIGRATOR_ROLE',
    'AUTH001_TEST_DATABASE_OWNER',
    'AUTH001_TEST_DATABASE_RUN_ID',
    'AUTH001_TEST_SERVER_ID',
  ];

  for (const key of required) {
    if (!env[key]) {
      throw new Error(`[E2E Preflight] ${key} must be explicitly provided; .env fallback is not permitted.`);
    }
  }

  const runId = env.AUTH001_TEST_DATABASE_RUN_ID;
  if (!UUID_V4_RE.test(runId)) {
    throw new Error('[E2E Preflight] AUTH001_TEST_DATABASE_RUN_ID must be a UUID v4.');
  }

  if (!/^\d+$/.test(env.AUTH001_TEST_DATABASE_PORT)) {
    throw new Error('[E2E Preflight] AUTH001_TEST_DATABASE_PORT must be a numeric port.');
  }
  const expectedPort = Number(env.AUTH001_TEST_DATABASE_PORT);
  if (!Number.isInteger(expectedPort) || expectedPort < 1 || expectedPort > 65535) {
    throw new Error('[E2E Preflight] AUTH001_TEST_DATABASE_PORT is out of range.');
  }

  const serverId = env.AUTH001_TEST_SERVER_ID;
  if (!/^\d{10,20}$/.test(serverId)) {
    throw new Error('[E2E Preflight] AUTH001_TEST_SERVER_ID must be a PostgreSQL system identifier.');
  }

  const databaseName = env.AUTH001_TEST_DATABASE_NAME;
  if (!DB_NAME_RE.test(databaseName)) {
    throw new Error('[E2E Preflight] AUTH001_TEST_DATABASE_NAME is malformed.');
  }
  if (FORBIDDEN_DATABASES.has(databaseName.toLowerCase())) {
    throw new Error(`[E2E Preflight] Protected database '${databaseName}' is forbidden for E2E tests.`);
  }
  if (!/_test$/i.test(databaseName)) {
    throw new Error(`[E2E Preflight] Disposable test database '${databaseName}' must end with '_test'.`);
  }

  const role = env.AUTH001_TEST_DATABASE_ROLE;
  const owner = env.AUTH001_TEST_DATABASE_OWNER;
  const migratorRole = env.AUTH001_TEST_MIGRATOR_ROLE;
  if (!IDENTIFIER_RE.test(role) || !IDENTIFIER_RE.test(owner) || !IDENTIFIER_RE.test(migratorRole)) {
    throw new Error('[E2E Preflight] Test database role identity is malformed.');
  }

  let url;
  try {
    url = new URL(env.DATABASE_URL);
  } catch {
    throw new Error('[E2E Preflight] DATABASE_URL is malformed.');
  }

  if (!['postgres:', 'postgresql:'].includes(url.protocol)) {
    throw new Error('[E2E Preflight] DATABASE_URL must use postgres:// or postgresql://.');
  }
  if (!LOOPBACK_HOST_RE.test(url.hostname)) {
    throw new Error(`[E2E Preflight] Non-loopback host '${url.hostname}' is forbidden.`);
  }
  if (Number(url.port || 5432) !== expectedPort) {
    throw new Error('[E2E Preflight] DATABASE_URL port does not match AUTH001_TEST_DATABASE_PORT.');
  }

  const urlDbName = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
  if (FORBIDDEN_DATABASES.has(urlDbName.toLowerCase())) {
    throw new Error(`[E2E Preflight] DATABASE_URL targets forbidden database '${urlDbName}'.`);
  }
  if (urlDbName !== databaseName) {
    throw new Error('[E2E Preflight] DATABASE_URL database does not match AUTH001_TEST_DATABASE_NAME.');
  }
  if (decodeURIComponent(url.username) !== role) {
    throw new Error('[E2E Preflight] DATABASE_URL role does not match AUTH001_TEST_DATABASE_ROLE.');
  }

  return {
    url,
    databaseName,
    expectedPort,
    role,
    migratorRole,
    owner,
    runId,
    serverId,
  };
}

export async function verifyPostgresTarget(env, client) {
  const expected = validateExplicitTestTarget(env);
  const result = await client.query(
    `
    SELECT current_database() AS database_name,
           current_user AS role_name,
           inet_server_port() AS port,
           (SELECT system_identifier::text FROM pg_control_system()) AS server_id,
           (SELECT pg_get_userbyid(datdba) FROM pg_database WHERE datname = current_database()) AS database_owner,
           (SELECT shobj_description(oid, 'pg_database') FROM pg_database WHERE datname = current_database()) AS database_comment,
           (SELECT rolsuper FROM pg_roles WHERE rolname = $1) AS migration_role_superuser,
           current_user = $1 AS is_migration_role,
           pg_has_role(current_user, $1, 'SET') AS can_set_migration_role
    `,
    [expected.migratorRole]
  );

  const actual = result.rows[0];
  if (!actual || actual.database_name !== expected.databaseName) {
    throw new Error('[E2E Preflight] Connected database identity does not match explicit test target.');
  }
  if (actual.role_name !== expected.role) {
    throw new Error('[E2E Preflight] Connected PostgreSQL role does not match explicit test role.');
  }
  if (Number(actual.port) !== expected.expectedPort) {
    throw new Error('[E2E Preflight] Connected PostgreSQL port does not match explicit test port.');
  }
  if (String(actual.server_id) !== expected.serverId) {
    throw new Error('[E2E Preflight] Connected PostgreSQL server identity does not match isolated test instance.');
  }
  if (actual.database_owner !== expected.owner) {
    throw new Error('[E2E Preflight] Test database owner does not match explicit owner role.');
  }
  if (actual.database_comment !== `codex-test-run:${expected.runId}`) {
    throw new Error('[E2E Preflight] Database is not marked with codex-test-run:<uuid> for this run.');
  }
  if (
    actual.migration_role_superuser !== false ||
    (actual.is_migration_role !== true && actual.can_set_migration_role !== true)
  ) {
    throw new Error(
      '[E2E Preflight] Migration role must exist, be non-superuser, and be settable by the test role.'
    );
  }

  const protectedDb = await client.query(
    `
    SELECT datname FROM pg_database
    WHERE lower(datname) = ANY($1::text[])
      AND has_database_privilege(current_user, datname, 'CONNECT')
    LIMIT 1
    `,
    [[...FORBIDDEN_DATABASES]]
  );
  if (protectedDb.rows.length > 0) {
    throw new Error(
      `[E2E Preflight] Test role has CONNECT privilege on protected database '${protectedDb.rows[0].datname}'.`
    );
  }

  return expected;
}

export async function runPreflight(env = process.env) {
  const expected = validateExplicitTestTarget(env);
  const pool = new Pool({
    connectionString: env.DATABASE_URL,
    max: 1,
    connectionTimeoutMillis: 5000,
  });

  try {
    const client = await pool.connect();
    try {
      await verifyPostgresTarget(env, client);
    } finally {
      client.release();
    }
  } finally {
    await pool.end();
  }

  process.env.AUTH001_TEST_PREFLIGHT_RUN_ID = expected.runId;
  process[PREFLIGHT_SYMBOL] = expected.runId;
  return expected;
}

await runPreflight();
