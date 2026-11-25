import { config } from './config';
import { createApp } from './app';
import { migrate } from './db/migrate';
import { pool } from './db/pool';
import { startJobs } from './jobs';
import { refreshPrices } from './services/prices';
import { ensurePlatformTenant } from './services/tenants';

async function main() {
  await migrate();
  await ensurePlatformTenant();
  await refreshPrices().catch((e) => console.warn('first price refresh failed:', e.message));
  const app = createApp();
  const server = app.listen(config.port, () => console.log(`Ginplach listening on ${config.appUrl} (port ${config.port})`));
  startJobs();
  const stop = () => {
    server.close(() => pool.end().then(() => process.exit(0)));
    setTimeout(() => process.exit(0), 8000).unref();
  };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
