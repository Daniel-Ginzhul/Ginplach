import express, { NextFunction, Request, Response } from 'express';
import path from 'path';
import { config } from './config';
import { apiRouter } from './api/v1';
import { AppError } from './lib/errors';
import { html } from './lib/html';
import { appRouter } from './web/routes/app';
import { consoleRouter } from './web/routes/console';
import { docsRouter } from './web/routes/docs';
import { publicRouter } from './web/routes/public';
import { pwaRouter } from './web/routes/pwa';
import { csrfCheck, loadContext } from './web/session';
import { layout } from './web/views/layout';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  app.use((req, res, next) => {
    res.set({
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'same-origin',
      'x-frame-options': 'DENY',
      'permissions-policy': 'camera=(), microphone=(), geolocation=()',
      'content-security-policy':
        "default-src 'self'; img-src 'self' https: data:; style-src 'self'; script-src 'self'; font-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
    });
    if (config.isProd) res.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
    next();
  });

  const root = path.join(__dirname, '..');
  app.use('/static', express.static(path.join(root, 'public'), { maxAge: '365d', immutable: true }));
  app.use('/fonts', express.static(path.join(root, 'public/fonts'), { maxAge: '365d', immutable: true }));

  // Partner API: JSON + API keys, no cookies.
  app.use('/api/v1', apiRouter);

  app.use(express.urlencoded({ extended: false, limit: '3mb' }));
  app.use(loadContext);
  app.use(pwaRouter);
  app.use(docsRouter);
  app.use(csrfCheck);
  app.use(publicRouter);
  app.use('/app', appRouter);
  app.use('/console', consoleRouter);

  app.use((req, _res, next) => next(new AppError(404, 'not_found', 'Page not found')));

  app.use((err: any, req: Request, res: Response, _next: NextFunction) => {
    const status = err instanceof AppError ? err.status : err?.type === 'entity.too.large' ? 413 : 500;
    if (status >= 500) console.error(err);
    const message = err instanceof AppError ? err.message : status === 413 ? 'That upload is too large.' : 'Something went wrong on our side. Please try again.';
    if (!req.tenant) return res.status(status).type('text').send(message);
    res.status(status).send(
      layout(req, {
        title: status === 404 ? 'Not found' : 'Error',
        nav: 'bare',
        body: html`<div class="auth"><h1>${status === 404 ? 'Nothing here' : status === 403 ? 'Not allowed' : 'Sorry'}</h1><p class="lede">${message}</p><a class="btn" href="${req.user ? '/app' : '/'}">Go back</a></div>`,
      }),
    );
  });
  return app;
}
