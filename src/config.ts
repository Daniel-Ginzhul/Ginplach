import fs from 'fs';
import path from 'path';

// Minimal .env loader for local development (Render injects real env vars).
const envFile = path.join(process.cwd(), '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^"(.*)"$/, '$1');
  }
}

function req(name: string, fallback?: string): string {
  const v = process.env[name] ?? fallback;
  if (v === undefined || v === '') throw new Error(`Missing required environment variable ${name}`);
  return v;
}

const isProd = process.env.NODE_ENV === 'production';

export const config = {
  isProd,
  port: Number(process.env.PORT || 3000),
  databaseUrl: req('DATABASE_URL'),
  sessionSecret: req('SESSION_SECRET', isProd ? undefined : 'dev-only-secret-change-me'),
  appUrl: (process.env.APP_URL || process.env.RENDER_EXTERNAL_URL || 'http://localhost:3000').replace(/\/$/, ''),
  adminEmail: process.env.ADMIN_EMAIL || '',
  priceMode: (process.env.PRICE_MODE || 'live') as 'live' | 'reference',
  priceRefreshSeconds: Math.max(60, Number(process.env.PRICE_REFRESH_SECONDS || 300)),
  dataRegion: process.env.DATA_REGION || 'eu-central (Frankfurt)',
  runJobs: (process.env.RUN_JOBS || 'true') === 'true',
  sessionDays: 14,
  signupsPerHourPerIp: Number(process.env.SIGNUPS_PER_HOUR_PER_IP || 20),
};
