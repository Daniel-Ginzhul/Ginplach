import type { Request } from 'express';
import { html, raw, SafeHtml } from '../../lib/html';
import { Asset, ASSETS } from '../../lib/assets';
import { units } from '../../lib/format';

export const csrf = (req: Request) => html`<input type="hidden" name="_csrf" value="${req.csrf}">`;

export function postButton(req: Request, action: string, label: string, opts: { cls?: string; confirm?: string; fields?: Record<string, string> } = {}): SafeHtml {
  return html`<form method="post" action="${action}" class="inline" ${opts.confirm ? raw(`data-confirm="${opts.confirm.replace(/"/g, '&quot;')}"`) : ''}>${csrf(req)}${Object.entries(opts.fields || {}).map(([k, v]) => html`<input type="hidden" name="${k}" value="${v}">`)}<button class="${opts.cls || 'link'}">${label}</button></form>`;
}

export function assetBadge(a: Asset): SafeHtml {
  return html`<span class="asset-dot a-${a.toLowerCase()}" aria-hidden="true"></span>`;
}

export function assetOptions(list: Asset[], selected?: string, balances?: Record<string, number>): SafeHtml {
  return html`${list.map((a) => html`<option value="${a}" ${a === selected ? raw('selected') : ''}>${ASSETS[a].short}${balances ? html` · ${units(a, balances[a] ?? 0)}` : ''}</option>`)}`;
}

export function field(label: string, input: SafeHtml, hint?: string): SafeHtml {
  return html`<label class="field"><span class="label">${label}</span>${input}${hint ? html`<span class="hint">${hint}</span>` : ''}</label>`;
}

export function empty(title: string, text: string, action?: SafeHtml): SafeHtml {
  return html`<div class="empty"><p class="empty-title">${title}</p><p>${text}</p>${action || ''}</div>`;
}

/** Inline SVG line chart; no client-side library. */
export function lineChart(points: number[], opts: { w?: number; h?: number; label: string; fill?: boolean } = { label: '' }): SafeHtml {
  const w = opts.w ?? 320;
  const h = opts.h ?? 80;
  if (points.length < 2) return html`<div class="chart-empty">${opts.label}: the chart fills in as prices are collected.</div>`;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const span = max - min || 1;
  const xy = points.map((p, i) => [(i / (points.length - 1)) * w, h - 6 - ((p - min) / span) * (h - 12)]);
  const d = xy.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join('');
  const area = `${d}L${w},${h}L0,${h}Z`;
  return raw(
    `<svg class="chart" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="${opts.label}">` +
      (opts.fill !== false ? `<path class="chart-area" d="${area}"/>` : '') +
      `<path class="chart-line" d="${d}" vector-effect="non-scaling-stroke"/></svg>`,
  );
}

export function progress(pct: number): SafeHtml {
  const p = Math.max(0, Math.min(100, pct));
  return html`<progress class="progress" value="${p.toFixed(1)}" max="100">${Math.round(p)}%</progress>`;
}

export function pager(base: string, page: number, hasMore: boolean, extra = ''): SafeHtml {
  if (page <= 1 && !hasMore) return html``;
  return html`<nav class="pager">${page > 1 ? html`<a href="${base}?page=${page - 1}${extra}">Newer</a>` : html`<span></span>`}<span>Page ${page}</span>${hasMore ? html`<a href="${base}?page=${page + 1}${extra}">Older</a>` : html`<span></span>`}</nav>`;
}
