// Bumped on every deploy so browsers and the service worker pick up new CSS/JS.
export const ASSET_VERSION = (process.env.RENDER_GIT_COMMIT || String(Date.now())).slice(0, 10);
