import { buildApp } from './app';
import { env } from './config/env';
import { pool } from './db/index';

async function startServer() {
  // Runtime role remains read-only with respect to schema changes. Fail
  // before serving partially working enrollment endpoints on a stale schema.
  try {
    const client = await pool.connect();
    try {
      await client.query('BEGIN READ ONLY');
      await client.query("SET LOCAL statement_timeout = '5s'");
      await client.query('SELECT qr_claim_hash FROM public.pairing_sessions LIMIT 0');
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    const code = (error as { code?: string }).code;
    console.error(code === '42703' || code === '42P01'
      ? 'Pairing database schema is outdated. Run npm run db:migrate with the authorized migration role before starting the backend.'
      : 'Pairing database schema check failed. Verify database connectivity and runtime permissions.');
    await pool.end().catch(() => {});
    process.exit(1);
  }
  const app = await buildApp();

  try {
    const address = await app.listen({ port: env.PORT, host: env.HOST });
    console.log(`🚀 Parental Control Backend Base listening at: ${address}`);
  } catch (err) {
    app.log.error(err);
    process.exit(1);
  }
}

startServer();
