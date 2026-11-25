import { Router } from 'express';
import { openApiSpec } from '../../api/openapi';
import { config } from '../../config';
import { html } from '../../lib/html';
import { EVENT_TYPES } from '../../services/webhooks';
import { layout } from '../views/layout';

export const docsRouter = Router();

docsRouter.get('/api/openapi.json', (_req, res) => {
  res.set('access-control-allow-origin', '*').json(openApiSpec());
});

const VERIFY_SNIPPET = `import crypto from 'node:crypto';

// raw = the exact request body as a string, header = Ginplach-Signature
export function verify(raw, header, secret) {
  const { t, v1 } = Object.fromEntries(header.split(',').map((p) => p.split('=')));
  if (Math.abs(Date.now() / 1000 - Number(t)) > 300) return false; // replay window
  const expected = crypto.createHmac('sha256', secret).update(\`\${t}.\${raw}\`).digest('hex');
  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(v1));
}`;

/** Human-readable reference generated from the same OpenAPI spec the API serves. */
docsRouter.get('/docs', (req, res) => {
  const spec: any = openApiSpec();
  const base = `${config.appUrl}/api/v1`;
  const ops: any[] = [];
  for (const [path, item] of Object.entries<any>(spec.paths)) {
    for (const method of ['get', 'post', 'patch', 'delete']) {
      if (!item[method]) continue;
      ops.push({ path, method, ...item[method], parameters: [...(item.parameters || []), ...(item[method].parameters || [])] });
    }
  }
  const curl = (o: any) => {
    const ex = o.requestBody?.content?.['application/json']?.example;
    const path = o.path.replace('{externalId}', 'cust_10482').replace('{ruleId}', '<rule id>');
    const qs = o.parameters.filter((p: any) => p.in === 'query' && p.required).map((p: any) => `${p.name}=${p.name === 'amount' ? '1000' : p.name === 'from' ? 'TRY' : 'XAU'}`).join('&');
    return `curl -X ${o.method.toUpperCase()} ${base}${path}${qs ? '?' + qs : ''} \\\n  -H "Authorization: Bearer $GINPLACH_KEY"${ex ? ` \\\n  -H "Content-Type: application/json" \\\n  -d '${JSON.stringify(ex)}'` : ''}`;
  };
  const body = html`
  <div class="docs">
    <aside class="docs-nav">
      <a href="#auth">Authentication</a>
      ${spec.tags.map((t: any) => html`<a href="#${t.name.toLowerCase()}">${t.name}</a>`)}
      <a href="#events">Webhook events</a>
      <a href="/api/openapi.json">OpenAPI JSON</a>
    </aside>
    <div class="docs-body">
      <h1>${spec.info.title}</h1>
      <p class="lede">${spec.info.description}</p>
      <section id="auth" class="doc-section">
        <h2>Authentication</h2>
        <p>Create a secret key under Developers in the partner console and send it on every request. Keys are per bank; each customer is addressed by your own id (<code>external_id</code>).</p>
        <pre><code>Authorization: Bearer gp_sk_…</code></pre>
        <p>Base URL <code>${base}</code>. Errors come back as <code>{"error": {"code", "message"}}</code> with a 4xx status. The limit is 600 requests a minute per key.</p>
      </section>
      ${spec.tags.map(
        (t: any) => html`<section id="${t.name.toLowerCase()}" class="doc-section">
          <h2>${t.name}</h2><p>${t.description}</p>
          ${ops
            .filter((o) => o.tags.includes(t.name))
            .map(
              (o) => html`<article class="endpoint">
                <h3><span class="method m-${o.method}">${o.method.toUpperCase()}</span> <code>${o.path}</code></h3>
                <p>${o.summary}${o.description ? html`. ${o.description}` : ''}</p>
                ${o.parameters.length
                  ? html`<table class="params"><tbody>${o.parameters.map((p: any) => html`<tr><td><code>${p.name}</code></td><td>${p.in}${p.required ? ', required' : ''}</td><td>${p.description || (p.schema?.enum ? p.schema.enum.join(' | ') : '')}</td></tr>`)}</tbody></table>`
                  : ''}
                <pre><code>${curl(o)}</code></pre>
              </article>`,
            )}
        </section>`,
      )}
      <section id="events" class="doc-section">
        <h2>Webhook events</h2>
        <p>Add endpoints in the console. Each event is POSTed as JSON with a <code>Ginplach-Signature</code> header. Return any 2xx; failures are retried after 1, 5, 30, 120, 360, 720 and 1440 minutes.</p>
        <ul class="events">${EVENT_TYPES.map((e) => html`<li><code>${e}</code></li>`)}</ul>
        <h3>Verifying a signature</h3>
        <pre><code>${VERIFY_SNIPPET}</code></pre>
      </section>
    </div>
  </div>`;
  res.send(layout(req, { title: 'API reference', body, wide: true }));
});
