import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const { Pool } = pg;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const E2E_DIR = __dirname;
const BACKEND_DIR = path.resolve(E2E_DIR, '../..');
const REPO_ROOT = path.resolve(BACKEND_DIR, '..');

const FORBIDDEN_DATABASES = new Set([
  'parental_control_admin_db',
  'parental_control_db',
  'parental_control_prod_db',
  'postgres',
  'template0',
  'template1',
]);

const PROTECTED_DATABASES = [
  'parental_control_admin_db',
  'parental_control_db',
  'parental_control_prod_db',
];

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|::1|\[::1\])$/;
const HEX_SECRET_RE = /^[0-9a-f]{48,64}$/;

function assertSafeEnvUrl(varName, rawValue) {
  if (!rawValue) return null;
  let parsed;
  try {
    parsed = new URL(rawValue);
  } catch {
    throw new Error(`[E2E Runner] ${varName} is malformed.`);
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error(`[E2E Runner] ${varName} must use postgres:// or postgresql://.`);
  }
  if (!LOOPBACK_HOST_RE.test(parsed.hostname)) {
    throw new Error(
      `[E2E Runner] Refusing non-loopback host '${parsed.hostname}' in ${varName}.`
    );
  }
  const dbName = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
  if (!dbName || FORBIDDEN_DATABASES.has(dbName.toLowerCase())) {
    throw new Error(
      `[E2E Runner] Refusing forbidden database '${dbName || '<empty>'}' in ${varName}.`
    );
  }
  return parsed;
}

function parseCliArgs(argv) {
  const tiers = new Set();
  const fileGlobs = [];
  let smokeOnly = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === '--smoke') {
      smokeOnly = true;
    } else if (arg.startsWith('--tier=')) {
      for (const token of arg.slice('--tier='.length).split(',')) {
        const trimmed = token.trim();
        if (!['1', '2', '3', '4'].includes(trimmed)) {
          throw new Error(`[E2E Runner] Invalid tier '${trimmed}'. Expected 1, 2, 3, or 4.`);
        }
        tiers.add(trimmed);
      }
    } else if (arg === '--tier' && argv[i + 1]) {
      const next = argv[++i];
      for (const token of next.split(',')) {
        const trimmed = token.trim();
        if (!['1', '2', '3', '4'].includes(trimmed)) {
          throw new Error(`[E2E Runner] Invalid tier '${trimmed}'. Expected 1, 2, 3, or 4.`);
        }
        tiers.add(trimmed);
      }
    } else if (arg.startsWith('--file=')) {
      fileGlobs.push(arg.slice('--file='.length));
    } else if (arg === '--file' && argv[i + 1]) {
      fileGlobs.push(argv[++i]);
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node --import tsx ./tests/e2e-security/run-e2e-security.mjs [--smoke] [--tier=1,2,3,4] [--file=<glob>]'
      );
      process.exit(0);
    } else if (!arg.startsWith('-')) {
      fileGlobs.push(arg);
    } else {
      throw new Error(`[E2E Runner] Unknown CLI flag: ${arg}`);
    }
  }

  return { tiers, fileGlobs, smokeOnly };
}

function discoverTestFiles(dir, baseDir = dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const results = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...discoverTestFiles(fullPath, baseDir));
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      results.push(path.relative(baseDir, fullPath).replaceAll('\\', '/'));
    }
  }
  return results.sort((a, b) => a.localeCompare(b, 'en'));
}

function globToRegExp(glob) {
  const normalized = glob.replaceAll('\\', '/').replace(/^\.\//, '');
  let regex = '^';
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === '*' && normalized[i + 1] === '*') {
      regex += '.*';
      i++;
    } else if (ch === '*') {
      regex += '[^/]*';
    } else if (ch === '?') {
      regex += '.';
    } else if ('\\^$.|+()[]{}'.includes(ch)) {
      regex += `\\${ch}`;
    } else {
      regex += ch;
    }
  }
  regex += '$';
  return new RegExp(regex, 'i');
}

function fileMatchesTiers(relPath, tiers) {
  const base = path.basename(relPath);
  const match = base.match(/^tier([1-4](?:-[1-4])*)-/i);
  if (!match || !match[1]) return false;
  const fileTiers = match[1].split('-');
  return fileTiers.some((t) => tiers.has(t));
}

function selectTestFiles(cli) {
  const allRelFiles = discoverTestFiles(E2E_DIR);
  if (allRelFiles.length === 0) {
    throw new Error('[E2E Runner] No *.test.ts files found under tests/e2e-security/.');
  }

  let selected = allRelFiles;

  if (cli.smokeOnly) {
    selected = selected.filter((rel) => rel === 'harness/smoke.test.ts');
  }

  if (cli.tiers.size > 0) {
    selected = selected.filter((rel) => fileMatchesTiers(rel, cli.tiers));
  }

  if (cli.fileGlobs.length > 0) {
    const matchers = cli.fileGlobs.map((g) => globToRegExp(g));
    selected = selected.filter((rel) => {
      const base = path.basename(rel);
      return matchers.some((rx) => rx.test(rel) || rx.test(base));
    });
  }

  if (selected.length === 0) {
    throw new Error('[E2E Runner] No test files matched the requested filters.');
  }

  return selected.map((rel) => `./tests/e2e-security/${rel}`);
}

function findPgBinary(name) {
  const isWin = process.platform === 'win32';
  const exeName = isWin ? `${name}.exe` : name;
  const localCandidate = path.join(REPO_ROOT, 'tools', 'pgsql', 'bin', exeName);
  if (fs.existsSync(localCandidate)) {
    return localCandidate;
  }

  const pathEntries = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.join(dir, exeName);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    if (isWin) {
      const bareCandidate = path.join(dir, name);
      if (fs.existsSync(bareCandidate)) {
        return bareCandidate;
      }
    }
  }
  return null;
}

function getFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('[E2E Runner] Failed to allocate ephemeral TCP port.')));
        return;
      }
      const { port } = addr;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

function assertHexSecret(val) {
  if (!HEX_SECRET_RE.test(val)) {
    throw new Error('[E2E Runner] Runtime secret format validation failed.');
  }
  return val;
}

function buildSanitizedChildEnv(overrides) {
  const blockedPrefixes = ['PG', 'SMTP_'];
  const blockedKeys = new Set([
    'DATABASE_URL',
    'E2E_PG_ADMIN_URL',
    'ENCRYPTION_MASTER_KEY',
    'IDENTIFIER_RATE_LIMIT_KEY',
    'JWT_ACCESS_SECRET',
    'REDIS_URL',
    'PORT',
    'HOST',
    'SERVER_URL',
  ]);

  const clean = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (blockedKeys.has(k) || k.startsWith('AUTH001_') || blockedPrefixes.some((p) => k.startsWith(p))) {
      continue;
    }
    clean[k] = v;
  }

  return {
    ...clean,
    ...overrides,
  };
}

function runPgTool(binPath, args, label, stdioOverride) {
  const res = spawnSync(binPath, args, {
    cwd: BACKEND_DIR,
    encoding: 'utf8',
    stdio: stdioOverride ?? 'pipe',
  });
  if (res.error) {
    throw res.error;
  }
  if (res.status !== 0) {
    throw new Error(
      `[E2E Runner] ${label} failed (exit ${res.status}):\n${res.stdout || ''}\n${res.stderr || ''}`
    );
  }
  return res;
}

async function main() {
  // 1. Fail-closed target check BEFORE touching anything
  assertSafeEnvUrl('DATABASE_URL', process.env.DATABASE_URL);
  const explicitAdminUrl = assertSafeEnvUrl('E2E_PG_ADMIN_URL', process.env.E2E_PG_ADMIN_URL);

  const cli = parseCliArgs(process.argv.slice(2));
  const testFiles = selectTestFiles(cli);

  const runId = crypto.randomUUID();
  const shortUuid = runId.replaceAll('-', '').slice(0, 12);
  const dbName = `e2e_sec_${shortUuid}_test`;
  const testAdminUser = 'e2e_test_admin';
  const migratorRole = 'parental_migrator';

  const testAdminPass = assertHexSecret(crypto.randomBytes(24).toString('hex'));
  const migratorPass = assertHexSecret(crypto.randomBytes(24).toString('hex'));
  const adminRolePass = assertHexSecret(crypto.randomBytes(24).toString('hex'));
  const archiveRolePass = assertHexSecret(crypto.randomBytes(24).toString('hex'));
  const attestationRolePass = assertHexSecret(crypto.randomBytes(24).toString('hex'));
  const superuserPass = assertHexSecret(crypto.randomBytes(24).toString('hex'));

  const encryptionMasterKey = assertHexSecret(crypto.randomBytes(32).toString('hex'));
  const rateLimitKey = assertHexSecret(crypto.randomBytes(32).toString('hex'));
  const jwtAccessSecret = assertHexSecret(crypto.randomBytes(32).toString('hex'));

  let mode = 'ephemeral';
  let pgCtlBin = null;
  let tempRoot = null;
  let pgDataDir = null;
  let pgPort = 5432;
  let adminPool = null;
  let cleanedUp = false;

  const cleanup = async () => {
    if (cleanedUp) return;
    cleanedUp = true;

    if (adminPool) {
      if (mode === 'external') {
        try {
          const client = await adminPool.connect();
          try {
            const dbsRes = await client.query(
              `
              SELECT datname
              FROM pg_database
              WHERE datname LIKE $1
                AND shobj_description(oid, 'pg_database') = $2
              `,
              [`e2e_sec_${shortUuid.slice(0, 8)}%`, `codex-test-run:${runId}`]
            );
            for (const row of dbsRes.rows) {
              const target = row.datname;
              await client.query(
                `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
                [target]
              );
              await client.query(`DROP DATABASE IF EXISTS "${target}" WITH (FORCE);`);
            }
          } finally {
            client.release();
          }
        } catch (err) {
          console.error('[E2E Runner] External DB cleanup error:', err);
        }
      }
      await adminPool.end().catch(() => {});
      adminPool = null;
    }

    if (mode === 'ephemeral' && pgCtlBin && pgDataDir && fs.existsSync(pgDataDir)) {
      try {
        spawnSync(pgCtlBin, ['-D', pgDataDir, '-m', 'immediate', '-w', 'stop'], {
          cwd: BACKEND_DIR,
          encoding: 'utf8',
          stdio: 'ignore',
        });
      } catch (err) {
        console.error('[E2E Runner] pg_ctl stop error:', err);
      }
    }

    if (tempRoot && fs.existsSync(tempRoot)) {
      try {
        fs.rmSync(tempRoot, { recursive: true, force: true });
      } catch (err) {
        console.error('[E2E Runner] Failed to remove temporary PG directory:', err);
      }
    }
  };

  const onSignal = (signal) => {
    console.error(`[E2E Runner] Received ${signal}, tearing down disposable PostgreSQL target...`);
    void cleanup().finally(() => {
      process.exit(130);
    });
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    let adminConnString;

    if (!explicitAdminUrl) {
      const initdbBin = findPgBinary('initdb');
      pgCtlBin = findPgBinary('pg_ctl');
      if (!initdbBin || !pgCtlBin) {
        throw new Error(
          '[E2E Runner] Neither E2E_PG_ADMIN_URL nor local initdb/pg_ctl binaries were found.'
        );
      }

      mode = 'ephemeral';
      pgPort = await getFreeLoopbackPort();
      tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'parental-e2e-pg-'));
      pgDataDir = path.join(tempRoot, 'data');
      const pwFile = path.join(tempRoot, 'pw.txt');
      const logFile = path.join(tempRoot, 'postgres.log');

      console.log(`[E2E Runner] Initializing ephemeral PostgreSQL 16 cluster on 127.0.0.1:${pgPort}...`);
      fs.writeFileSync(pwFile, superuserPass, { encoding: 'utf8', mode: 0o600 });
      try {
        runPgTool(
          initdbBin,
          [
            '-D',
            pgDataDir,
            '-U',
            'e2e_superuser',
            '-A',
            'scram-sha-256',
            `--pwfile=${pwFile}`,
            '--encoding=UTF8',
            '--locale=C',
            '--no-sync',
          ],
          'initdb'
        );
      } finally {
        fs.rmSync(pwFile, { force: true });
      }

      const ctlOutFile = path.join(tempRoot, 'pg_ctl.log');
      const ctlOutFd = fs.openSync(ctlOutFile, 'a');
      try {
        runPgTool(
          pgCtlBin,
          [
            '-D',
            pgDataDir,
            '-l',
            logFile,
            '-o',
            `-p ${pgPort} -h 127.0.0.1 -c listen_addresses=127.0.0.1`,
            '-w',
            'start',
          ],
          'pg_ctl start',
          ['ignore', ctlOutFd, ctlOutFd]
        );
      } finally {
        fs.closeSync(ctlOutFd);
      }

      adminConnString = `postgres://e2e_superuser:${superuserPass}@127.0.0.1:${pgPort}/postgres`;
      console.log(`[E2E Runner] Ephemeral PostgreSQL 16 cluster started on 127.0.0.1:${pgPort}`);
    } else {
      mode = 'external';
      pgPort = Number(explicitAdminUrl.port || 5432);
      adminConnString = explicitAdminUrl.toString();
      console.log(`[E2E Runner] Using isolated E2E_PG_ADMIN_URL on ${explicitAdminUrl.hostname}:${pgPort}`);
    }

    adminPool = new Pool({
      connectionString: adminConnString,
      max: 2,
      connectionTimeoutMillis: 10000,
    });

    let serverId = '';
    const adminClient = await adminPool.connect();
    try {
      // Verify protected DBs are not accessible to PUBLIC
      const pubCheck = await adminClient.query(
        `
        SELECT datname
        FROM pg_database
        WHERE lower(datname) = ANY($1::text[])
          AND has_database_privilege('public', datname, 'CONNECT')
        LIMIT 1
        `,
        [PROTECTED_DATABASES]
      );
      if (pubCheck.rows.length > 0) {
        throw new Error(
          `[E2E Runner] Safety Violation: PUBLIC has CONNECT privilege on '${pubCheck.rows[0].datname}'.`
        );
      }

      // Bootstrap Section 8.6 roles + e2e_test_admin with runtime-generated passwords
      await adminClient.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parental_migrator') THEN
            CREATE ROLE parental_migrator WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parental_audit_pruner') THEN
            CREATE ROLE parental_audit_pruner WITH NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parental_admin') THEN
            CREATE ROLE parental_admin WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parental_audit_archive') THEN
            CREATE ROLE parental_audit_archive WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'parental_audit_attestation') THEN
            CREATE ROLE parental_audit_attestation WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT;
          END IF;
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${testAdminUser}') THEN
            CREATE ROLE ${testAdminUser} WITH LOGIN NOSUPERUSER CREATEDB CREATEROLE;
          END IF;
        END $$;
      `);

      await adminClient.query(`ALTER ROLE parental_migrator WITH ENCRYPTED PASSWORD '${migratorPass}';`);
      await adminClient.query(`ALTER ROLE parental_admin WITH ENCRYPTED PASSWORD '${adminRolePass}';`);
      await adminClient.query(`ALTER ROLE parental_audit_archive WITH ENCRYPTED PASSWORD '${archiveRolePass}';`);
      await adminClient.query(`ALTER ROLE parental_audit_attestation WITH ENCRYPTED PASSWORD '${attestationRolePass}';`);
      await adminClient.query(`ALTER ROLE "${testAdminUser}" WITH ENCRYPTED PASSWORD '${testAdminPass}';`);

      await adminClient.query(`GRANT pg_monitor TO "${testAdminUser}";`);
      await adminClient.query(`GRANT parental_audit_pruner TO "${testAdminUser}" WITH ADMIN OPTION;`);
      await adminClient.query(`GRANT parental_migrator TO "${testAdminUser}" WITH ADMIN OPTION;`);

      for (const sysDb of ['postgres', 'template0', 'template1']) {
        await adminClient.query(
          `REVOKE CONNECT ON DATABASE "${sysDb}" FROM PUBLIC, "${testAdminUser}", parental_migrator, parental_admin, parental_audit_archive, parental_audit_attestation, parental_audit_pruner;`
        );
      }

      await adminClient.query(`CREATE DATABASE "${dbName}" OWNER "${testAdminUser}" TEMPLATE template0;`);
      await adminClient.query(`COMMENT ON DATABASE "${dbName}" IS 'codex-test-run:${runId}';`);

      const sysRes = await adminClient.query('SELECT system_identifier::text AS server_id FROM pg_control_system();');
      serverId = String(sysRes.rows[0]?.server_id || '');
      if (!/^\d{10,20}$/.test(serverId)) {
        throw new Error(`[E2E Runner] Invalid PostgreSQL system_identifier: '${serverId}'.`);
      }
    } finally {
      adminClient.release();
    }

    // Configure public schema inside disposable DB
    const dbAdminUrl = new URL(adminConnString);
    dbAdminUrl.pathname = `/${dbName}`;
    const targetAdminPool = new Pool({
      connectionString: dbAdminUrl.toString(),
      max: 1,
      connectionTimeoutMillis: 10000,
    });
    try {
      const c = await targetAdminPool.connect();
      try {
        await c.query('ALTER SCHEMA public OWNER TO parental_migrator;');
        await c.query('GRANT CREATE ON SCHEMA public TO parental_migrator;');
        await c.query('GRANT parental_audit_pruner TO parental_migrator WITH ADMIN OPTION;');
      } finally {
        c.release();
      }
    } finally {
      await targetAdminPool.end().catch(() => {});
    }

    const testDatabaseUrl = `postgres://${testAdminUser}:${testAdminPass}@127.0.0.1:${pgPort}/${dbName}`;
    const childEnv = buildSanitizedChildEnv({
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      AUTH001_TEST_DATABASE_NAME: dbName,
      AUTH001_TEST_DATABASE_PORT: String(pgPort),
      AUTH001_TEST_DATABASE_ROLE: testAdminUser,
      AUTH001_TEST_MIGRATOR_ROLE: migratorRole,
      AUTH001_TEST_DATABASE_OWNER: testAdminUser,
      AUTH001_TEST_DATABASE_RUN_ID: runId,
      AUTH001_TEST_SERVER_ID: serverId,
      AUTH001_ADMIN_ROLE_PASSWORD: adminRolePass,
      AUTH001_ARCHIVE_ROLE_PASSWORD: archiveRolePass,
      AUTH001_ATTESTATION_ROLE_PASSWORD: attestationRolePass,
      E2E_MIGRATOR_ROLE_PASSWORD: migratorPass,
      ENCRYPTION_MASTER_KEY: encryptionMasterKey,
      IDENTIFIER_RATE_LIMIT_KEY: rateLimitKey,
      JWT_ACCESS_SECRET: jwtAccessSecret,
      LOG_LEVEL: process.env.E2E_LOG_LEVEL || 'error',
    });

    console.log(`[E2E Runner] Applying all discovered migrations to disposable DB '${dbName}'...`);
    const migrateRes = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        './tests/e2e-security/harness/preflight-entry.mjs',
        './src/db/migrate.ts',
      ],
      {
        cwd: BACKEND_DIR,
        env: childEnv,
        stdio: 'inherit',
      }
    );
    if (migrateRes.error) throw migrateRes.error;
    if (migrateRes.status !== 0) {
      throw new Error(`[E2E Runner] Migrations failed with exit code ${migrateRes.status}.`);
    }

    // Grant runtime privileges on migrated objects to e2e_test_admin (mirrors CI)
    const grantPool = new Pool({
      connectionString: dbAdminUrl.toString(),
      max: 1,
      connectionTimeoutMillis: 10000,
    });
    try {
      const c = await grantPool.connect();
      try {
        await c.query(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${testAdminUser}";`);
        await c.query(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${testAdminUser}";`);
        await c.query(`GRANT ALL ON ALL FUNCTIONS IN SCHEMA public TO "${testAdminUser}";`);
        await c.query(`GRANT ALL ON SCHEMA public TO "${testAdminUser}";`);
      } finally {
        c.release();
      }
    } finally {
      await grantPool.end().catch(() => {});
    }

    console.log(`[E2E Runner] Executing ${testFiles.length} test file(s): ${testFiles.join(', ')}`);
    const testRes = spawnSync(
      process.execPath,
      [
        '--import',
        'tsx',
        '--import',
        './tests/e2e-security/harness/preflight-entry.mjs',
        '--test',
        '--test-concurrency=1',
        ...testFiles,
      ],
      {
        cwd: BACKEND_DIR,
        env: childEnv,
        stdio: 'inherit',
      }
    );
    if (testRes.error) throw testRes.error;
    process.exitCode = testRes.status ?? 1;
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
