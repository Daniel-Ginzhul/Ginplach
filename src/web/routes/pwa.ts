import { Router } from 'express';
import { iconPng } from '../../lib/png';
import { onColor, tenantBySlug } from '../../services/tenants';
import { ASSET_VERSION } from '../assets-version';

export const pwaRouter = Router();

const iconCache = new Map<string, Buffer>();

/** Web app manifest in the current bank's name and colours, so "Add to Home Screen" installs their app. */
pwaRouter.get('/manifest.webmanifest', (req, res) => {
  const t = req.tenant;
  res.type('application/manifest+json').send(
    JSON.stringify({
      id: `/?bank=${t.slug}`,
      name: t.name,
      short_name: t.name.slice(0, 12),
      description: t.tagline,
      start_url: '/app',
      scope: '/',
      display: 'standalone',
      orientation: 'portrait',
      background_color: t.color_paper,
      theme_color: t.color_paper,
      icons: [
        { src: `/icons/${t.slug}-192.png`, sizes: '192x192', type: 'image/png', purpose: 'any' },
        { src: `/icons/${t.slug}-512.png`, sizes: '512x512', type: 'image/png', purpose: 'any' },
        { src: `/icons/${t.slug}-512.png`, sizes: '512x512', type: 'image/png', purpose: 'maskable' },
      ],
      shortcuts: [
        { name: 'Move money', url: '/app/move' },
        { name: 'Auto-save', url: '/app/save' },
      ],
    }),
  );
});

pwaRouter.get('/icons/:file', async (req, res) => {
  const m = String(req.params.file).match(/^([a-z0-9-]+)-(180|192|512)\.png$/);
  if (!m) return res.status(404).end();
  const t = await tenantBySlug(m[1]);
  if (!t) return res.status(404).end();
  const key = `${t.slug}-${m[2]}-${t.color_primary}-${t.color_paper}-${t.color_ink}`;
  let png = iconCache.get(key);
  if (!png) {
    png = iconPng(Number(m[2]), t.color_primary, t.color_paper, t.color_ink);
    iconCache.set(key, png);
  }
  res.set('cache-control', 'public, max-age=86400').type('image/png').send(png);
});

/** Each bank's colours as CSS variables; the rest of the design reads from these. */
pwaRouter.get('/brand/:file', async (req, res) => {
  const m = String(req.params.file).match(/^([a-z0-9-]+)\.css$/);
  const t = m ? await tenantBySlug(m[1]) : undefined;
  if (!t) return res.status(404).end();
  res
    .set('cache-control', 'public, max-age=31536000, immutable')
    .type('text/css')
    .send(`:root{--brand:${t.color_primary};--on-brand:${onColor(t.color_primary)};--ink:${t.color_ink};--paper:${t.color_paper};}`);
});

pwaRouter.get('/sw.js', (_req, res) => {
  res.set('cache-control', 'no-cache').type('application/javascript').send(SERVICE_WORKER.replace('__VERSION__', ASSET_VERSION));
});

// Network first for pages (balances must be fresh), cache first for static files, offline page as fallback.
const SERVICE_WORKER = `
const CACHE = 'ginplach-__VERSION__';
const SHELL = ['/offline', '/static/css/app.css?v=__VERSION__', '/static/js/app.js?v=__VERSION__'];
self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname.startsWith('/api/')) return;
  if (url.pathname.startsWith('/static/') || url.pathname.startsWith('/fonts/') || url.pathname.startsWith('/icons/') || url.pathname.startsWith('/brand/')) {
    e.respondWith(caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) { const copy = res.clone(); caches.open(CACHE).then((c) => c.put(req, copy)); }
      return res;
    })));
    return;
  }
  if (req.mode === 'navigate') {
    e.respondWith(fetch(req).catch(() => caches.match('/offline')));
  }
});
`;
