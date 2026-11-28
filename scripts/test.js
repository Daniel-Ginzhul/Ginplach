#!/usr/bin/env node
// One command for the whole suite:  npm run test:all
// Builds, starts the app on a spare port against TEST_DATABASE_URL (a throwaway Postgres
// database, wiped first), runs unit and end-to-end tests, then stops the app.
// With Docker and nothing else installed:  docker compose -f docker-compose.test.yml run --rm tests
const { spawn, spawnSync } = require('node:child_process');
const net = require('node:net');
const path = require('node:path');

const root = path.join(__dirname, '..');
const dbUrl = process.env.TEST_DATABASE_URL;
if (!dbUrl) {
  console.error('Set TEST_DATABASE_URL to a throwaway Postgres database, e.g.\n  TEST_DATABASE_URL=postgres://ginplach:ginplach@localhost:5432/ginplach_test npm run test:all');
  process.exit(2);
}
if (!/test/i.test(new URL(dbUrl).pathname)) {
  console.error('Refusing to run: the database name in TEST_DATABASE_URL must contain "test", because it is wiped first.');
  process.exit(2);
}

const run = (cmd, args, env = {}) => spawnSync(cmd, args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...env } }).status;

const freePort = () =>
  new Promise((res) => {
    const s = net.createServer().listen(0, () => {
      const p = s.address().port;
      s.close(() => res(p));
    });
  });

async function wipe() {
  const { Client } = require('pg');
  const c = new Client({ connectionString: dbUrl });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await c.end();
}

(async () => {
  if (process.env.SKIP_BUILD !== '1' && run('npm', ['run', 'build']) !== 0) process.exit(1);
  await wipe();
  const port = await freePort();
  const operator = 'operator@test.invalid';
  const env = {
    ...process.env,
    DATABASE_URL: dbUrl,
    PORT: String(port),
    APP_URL: `http://localhost:${port}`,
    SESSION_SECRET: 'test-only-secret-' + Date.now(),
    ADMIN_EMAIL: operator,
    PRICE_MODE: 'reference',
    NODE_ENV: 'test',
    SIGNUPS_PER_HOUR_PER_IP: '1000',
  };
  const app = spawn('node', ['dist/server.js'], { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  app.stdout.on('data', (d) => (log += d));
  app.stderr.on('data', (d) => (log += d));
  const base = `http://localhost:${port}`;
  let up = false;
  for (let i = 0; i < 60 && !up; i++) {
    await new Promise((r) => setTimeout(r, 500));
    up = await fetch(base + '/healthz').then((r) => r.ok, () => false);
  }
  if (!up) {
    console.error('App did not start:\n' + log);
    app.kill();
    process.exit(1);
  }
  // The app prints a one-time operator setup link at startup; the tests use it to create the operator.
  const setupUrl = (log.match(/Operator setup link for .*?: (\S+)/) || [])[1] || '';
  const operatorPassword = 'op-' + require('node:crypto').randomBytes(9).toString('hex');
  const files = (process.env.TEST_FILES || 'test/unit.test.js test/flows.test.js test/security.test.js').split(/\s+/).filter(Boolean);
  const status = run('node', ['--test', '--test-concurrency=1', ...files], { BASE_URL: base, OPERATOR_EMAIL: operator, OPERATOR_SETUP_URL: setupUrl, OPERATOR_PASSWORD: operatorPassword, DATABASE_URL: dbUrl });
  app.kill('SIGTERM');
  if (status !== 0 && process.env.SHOW_APP_LOG === '1') console.error('\n--- app log ---\n' + log);
  process.exit(status ?? 1);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
