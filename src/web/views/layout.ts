import type { Request } from 'express';
import { html, raw, SafeHtml } from '../../lib/html';
import { ASSET_VERSION } from '../assets-version';

type Nav = 'public' | 'app' | 'console' | 'bare';

const APP_TABS: [string, string, string][] = [
  ['/app', 'Home', 'home'],
  ['/app/move', 'Move', 'move'],
  ['/app/save', 'Auto-save', 'save'],
  ['/app/activity', 'Activity', 'activity'],
  ['/app/profile', 'You', 'you'],
];

const CONSOLE_TABS: [string, string][] = [
  ['/console', 'Overview'],
  ['/console/customers', 'Customers'],
  ['/console/brand', 'Brand'],
  ['/console/developers', 'Developers'],
  ['/console/settings', 'Settings'],
  ['/console/log', 'Audit log'],
];

const ICONS: Record<string, string> = {
  home: '<path d="M4 11.5 12 5l8 6.5V20h-5.5v-5h-5v5H4z"/>',
  move: '<path d="M5 8h12l-3-3M19 16H7l3 3"/>',
  save: '<circle cx="12" cy="12" r="7.5"/><path d="M12 8v4l2.5 2"/>',
  activity: '<path d="M4 7h16M4 12h10M4 17h13"/>',
  you: '<circle cx="12" cy="9" r="3.5"/><path d="M5 20c1.2-3.6 4-5 7-5s5.8 1.4 7 5"/>',
};

export function icon(name: string): SafeHtml {
  return raw(`<svg class="ico" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`);
}

export function brandMark(req: Request): SafeHtml {
  const t = req.tenant;
  return t.logo_url
    ? html`<img class="logo" src="${t.logo_url}" alt="${t.name}">`
    : html`<span class="wordmark"><span class="coin" aria-hidden="true"></span>${t.name}</span>`;
}

export function layout(req: Request, opts: { title: string; body: SafeHtml; nav?: Nav; active?: string; wide?: boolean }): string {
  const t = req.tenant;
  const nav = opts.nav ?? 'public';
  const u = req.user;
  const flash = req.flash;
  const brandHref = `/brand/${t.slug}.css?v=${new Date(t.updated_at).getTime()}`;
  const header =
    nav === 'bare'
      ? ''
      : html`<header class="top">
      <a class="brand" href="${u ? '/app' : '/'}">${brandMark(req)}</a>
      ${nav === 'app'
        ? html`<nav class="tabs" aria-label="Main">${APP_TABS.map(([href, label, key]) => html`<a href="${href}" class="${opts.active === key ? 'on' : ''}">${icon(key)}<span>${label}</span></a>`)}</nav>
          ${u?.role === 'partner_admin' ? html`<a class="console-link" href="/console">Console</a>` : ''}`
        : nav === 'console'
          ? html`<nav class="console-tabs" aria-label="Console">${CONSOLE_TABS.map(([href, label]) => html`<a href="${href}" class="${opts.active === href ? 'on' : ''}">${label}</a>`)}${u?.is_operator ? html`<a href="/console/banks" class="${opts.active === '/console/banks' ? 'on' : ''}">Banks</a>` : ''}</nav>
             <a class="console-link" href="/app">My savings</a>`
          : html`<nav class="public-nav">${u ? html`<a href="/app" class="btn small">Open app</a>` : html`<a href="/login">Log in</a><a href="/signup" class="btn small">Create account</a>`}</nav>`}
    </header>`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${html`${opts.title}`} · ${html`${t.name}`}</title>
<meta name="description" content="${html`${t.tagline}`}">
<meta name="theme-color" content="${html`${t.color_paper}`}">
<link rel="manifest" href="/manifest.webmanifest">
<link rel="icon" href="/icons/${t.slug}-192.png" type="image/png">
<link rel="apple-touch-icon" href="/icons/${t.slug}-180.png">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="default">
<meta name="apple-mobile-web-app-title" content="${html`${t.name}`}">
<link rel="stylesheet" href="/static/css/app.css?v=${ASSET_VERSION}">
<link rel="stylesheet" href="${brandHref}">
<script src="/static/js/app.js?v=${ASSET_VERSION}" defer></script>
</head>
<body class="nav-${nav}">
<div class="sandbox" role="note">Sandbox. Balances use test money, prices are live.</div>
${header}
<main class="${opts.wide ? 'wide' : ''}">
${flash ? html`<div class="flash ${flash.kind}" role="${flash.kind === 'error' ? 'alert' : 'status'}"><p>${flash.text}</p>${flash.secret ? html`<div class="secret"><code id="secret">${flash.secret}</code><button type="button" class="link" data-copy="#secret">Copy</button></div><p class="hint">This is shown once. Store it somewhere safe now.</p>` : ''}</div>` : ''}
${opts.body}
</main>
</body>
</html>`;
}
