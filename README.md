# Ginplach

Auto-savings into gold and dollars that a Turkish bank or fintech can put inside its own app, under its own name.

A customer links their card purchases, picks what to save into (gold, US dollars, USDC or a US Treasury money fund), and Ginplach does the rest: it rounds each purchase up, adds a weekly or monthly amount if they want one, and converts the savings at live prices.

> **Sandbox.** Every balance in this build is test money. Prices are live, but nothing touches a real bank account, card, exchange or blockchain. See [Going live](#going-live-with-real-money).

## What's in it

**Customer app** (`/app`, installable on iPhone and Android)

- Sign up with email and password. No demo users, no sample data: every account starts empty.
- Home: total value in lira and dollars, a wallet for each asset, gold price chart, goals, recent activity.
- Wallets: TRY, USD, gold (grams), USDC, BENJI.
- Move money between any two wallets with a live quote, a review receipt and a confirmation.
- Add and withdraw test money (sandbox limits: ₺250,000 or $10,000 per deposit).
- Auto-save rules
  - Round-ups to the next ₺1, ₺5, ₺10 or ₺50, with a multiplier (1x to 10x) and an optional monthly cap.
  - Recurring amounts, weekly or monthly, run at 09:00 Istanbul time.
  - Pause, resume, skip next run, edit, delete, "save now".
- Purchases: arrive from the bank over the API, or the customer uploads a card statement CSV (Turkish or English headers, `;` or `,`, Turkish number format all handled).
- Goals with progress, activity history with filters, data export (JSON), sign out everywhere, delete account.
- Three-step welcome: pick an asset, set a round-up, add test money.

**Bank console** (`/console`)

- Overview: customers, money held, auto-saves, spread earned.
- Customers: search, detail, one-time password reset links.
- Brand: name, colours (with a contrast check), logo, custom domain, with a live phone preview.
- Developers: API keys, webhook endpoints, delivery log with retry.
- Settings: minimum batch size, spread, default round-up, which assets are offered, data region.
- Audit log of every admin action.
- Operator only: create banks, suspend and reactivate them.

**Partner API** (`/api/v1`, documented at `/docs`, OpenAPI 3.1 at `/api/openapi.json`)

- Customers, purchases (transactions), deposits, withdrawals, conversions, quotes, prices, operations, savings rules.
- `Authorization: Bearer gp_sk_...` keys, one bank per key, 600 requests a minute.
- Idempotent imports: send the same transaction id twice and it's stored once.

**Webhooks**: `customer.created`, `deposit.completed`, `withdrawal.completed`, `conversion.completed`, `auto_save.completed`, `transactions.imported`, `rule.created`, `rule.updated`, `rule.deleted`, `goal.reached`, `test.ping`. Signed, retried with backoff for about two days.

## The assets

| Asset | What it is | How the sandbox prices it |
|---|---|---|
| TRY | Turkish lira | Live USD/TRY rate |
| USD | US dollars | 1.00 |
| XAU | Gold, in grams | Live spot price per troy ounce ÷ 31.1035 |
| USDC | Circle's dollar stablecoin, issued natively on Stellar | Live price |
| BENJI | Franklin OnChain U.S. Government Money Fund, which holds US Treasuries and keeps its records on Stellar | Fixed at its $1.00 target NAV. Daily dividends are not simulated. |

Price sources: gold-api.com (gold), open.er-api.com with frankfurter.app as fallback (USD/TRY), CoinGecko (USDC). If a source is down the app falls back to the last stored price, then to a reference price. A price older than three refresh cycles is labelled "out of date" and a fallback is labelled "reference price, not live", on screen and in the API (`status`, `live`, `price_status`, `prices_live`). Conversions and automatic saves are refused while a price they use is out of date (API error `prices_not_live`, HTTP 409); pending saves wait for the next sweep. The fallback price only trades when the server runs with `PRICE_MODE=reference`.

The bank's spread (set in Settings, in basis points) is charged on every conversion and shown on the receipt. Every amount is kept in whole smallest units (kuruş, cents, 0.00000001 g of gold or token): the fee rounds up and the amount received rounds down.

## Run it locally

You need Node 20 or newer and Postgres 14 or newer.

```bash
cp .env.example .env        # then set DATABASE_URL, SESSION_SECRET, ADMIN_EMAIL
npm install
npm run build
npm start                   # http://localhost:3000
```

Or with Docker:

```bash
ADMIN_EMAIL=you@example.com docker compose up --build
```

Share, setup and reset links are built from `APP_URL`, which defaults to `http://localhost:3000`. Those links only open on the same Mac. To open them from a phone or another computer, start with an address that device can reach, for example `APP_URL=http://192.168.1.20:3000 ADMIN_EMAIL=you@example.com docker compose up --build` (your Mac's address on the Wi-Fi), or a tunnel URL.

Migrations run on start. On the first start the server prints a one-time operator setup link in its log (`Operator setup link for <ADMIN_EMAIL> ...`, valid 7 days). Open it to set the operator password; that account gets the console. Public sign-up never makes anyone the operator. If the link expires, restart the app to print a new one.

## Launch on Render

1. On Render, choose **New → Blueprint** and point it at this repository. It reads `render.yaml` and creates the web service and a Postgres database, both in Frankfurt.
2. When asked, set `ADMIN_EMAIL` to your own email. `SESSION_SECRET` is generated for you.
3. Wait for the first deploy, open the service's log on Render, and open the operator setup link it printed. Set a password there. You're the operator.
4. Go to **Console → Banks** and create a bank. You get a seven-day setup link for that bank's admin.
5. Customers of that bank sign up at `https://<your-app>/b/<bank-slug>`, or at the bank's own domain once it's set in Brand and pointed at Render.

Things to know about Render's free plan (check Render's pricing page, since these change):

- **The free Postgres database expires** after a set period (30 days at the time of writing). Move to a paid database before then, or export with `pg_dump`, or the data is gone.
- **The free web service sleeps** after about 15 minutes without visits. Background jobs (recurring saves, webhooks, prices) pause while it sleeps and catch up when it wakes. For a real pilot use a paid instance.

## Install on a phone

The app is a Progressive Web App, so there's nothing to download from a store.

- **iPhone:** open the site in Safari, tap Share, then **Add to Home Screen**.
- **Android:** open the site in Chrome and tap **Install app** (the app also shows its own Install button).

Each bank gets its own icon, name and colours on the home screen.

**App Store and Google Play.** To list it in the stores, wrap the same app with [Capacitor](https://capacitorjs.com/) (`npx cap init`, `npx cap add ios`, `npx cap add android`, point it at your deployed URL). Publishing needs your own Apple Developer account (paid yearly) and Google Play developer account (one-time fee). Apple can reject apps that are only a website in a wrapper, so a store version should add something native, such as Face ID sign-in or push notifications.

## Using the API

Create a key in **Console → Developers**. Then:

```bash
curl -X POST https://<your-app>/api/v1/customers \
  -H "Authorization: Bearer gp_sk_..." \
  -H "Content-Type: application/json" \
  -d '{"external_id":"cust-1001","email":"ayse@example.com","name":"Ayşe Yılmaz"}'

curl -X POST https://<your-app>/api/v1/customers/cust-1001/transactions \
  -H "Authorization: Bearer gp_sk_..." \
  -H "Content-Type: application/json" \
  -d '{"transactions":[{"id":"tx-1","amount":"87.40","merchant":"Migros","occurred_at":"2026-11-20T10:15:00Z"}]}'
```

A customer created over the API gets into the app through a one-time activation link: `POST /api/v1/customers/{external_id}/activation-link` returns a `url` valid for 7 days that you send to the customer. Public sign-up with that email is refused, so nobody can claim a provisioned account just by knowing the email.

Amounts are plain decimal strings with a dot, like `"1234.56"`. Turkish-style `"1.234,56"` is rejected with a 400.

Send an `Idempotency-Key` header on POST, PATCH and DELETE. A retry with the same key and body gets the first answer back (with `Idempotent-Replayed: true`) instead of moving money twice; the same key with a different body gets a 422. Keys are kept for 7 days.

Full reference with request and response bodies: `/docs`.

### Verifying webhooks

Every delivery carries a `Ginplach-Signature: t=<unix seconds>,v1=<hex>` header. `v1` is HMAC-SHA256 of `"<t>.<raw body>"` with the endpoint's secret.

```js
const crypto = require('crypto');
function verify(rawBody, header, secret) {
  const parts = Object.fromEntries(header.split(',').map(p => p.split('=')));
  const expected = crypto.createHmac('sha256', secret).update(`${parts.t}.${rawBody}`).digest('hex');
  const fresh = Math.abs(Date.now() / 1000 - Number(parts.t)) < 300;
  return fresh && crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts.v1));
}
```

Failed deliveries are retried after 1, 5, 30, 120, 360, 720 and 1440 minutes.

## Going live with real money

This build never moves real money. To do that, a licensed party has to sit behind each step. In outline (this is not legal advice; get Turkish counsel before a pilot):

- **Lira and dollar balances** must be held by a licensed bank or an e-money / payment institution. The partner bank is the natural place.
- **Gold** is usually bought and held by the bank itself (gold accounts are common in Turkish banking), so Ginplach would call the bank's gold-account API instead of its own ledger.
- **USDC and other crypto assets.** Turkey's 2024 amendments to the Capital Markets Law put crypto asset service providers under Capital Markets Board (SPK) licensing, so holding USDC for customers needs a licensed provider.
- **BENJI** is a permissioned fund: investors are onboarded and checked by Franklin Templeton, and access depends on the investor's country. Offering it to Turkish customers would need an arrangement with Franklin Templeton and a review of whether it can be offered in Turkey at all.

The code is built for this: every movement is an operation plus double-entry ledger lines, so swapping the sandbox wallet for a partner's API is a change in `src/services/wallet.ts`, not in the app.

## Data residency (Turkey)

- KVKK (Law No. 6698) restricts sending personal data abroad.
- BDDK rules require banks to keep their primary and secondary information systems in Turkey, and a bank will expect the same of a vendor holding its customers' data.
- Render has no Turkish region. For a bank pilot, run the Docker image (`Dockerfile`) on a host in Turkey, with Postgres in Turkey too.
- Each bank records its data region (`DATA_REGION`, shown in Settings) so this is visible and auditable.

Render in Frankfurt is fine for demos with test accounts.

## Security

- Passwords hashed with bcrypt (cost 12); sessions stored server-side with hashed tokens; 14-day expiry.
- CSRF token on every form; strict Content-Security-Policy with no inline scripts or styles.
- Rate limits on sign-in, sign-up and the API.
- API keys and reset tokens stored only as hashes and shown once.
- Webhook URLs checked against private network addresses in production.
- No secrets in the repository: configuration comes from environment variables (`.env.example` lists them).

## Project layout

```
src/
  server.ts            start-up: migrations, prices, jobs
  app.ts               Express app, security headers, routing
  jobs.ts              background jobs (prices, recurring saves, sweep, webhooks, cleanup)
  db/                  pool, migration runner, SQL migrations
  services/            wallet, prices, savings, transactions, goals, tenants, users, webhooks, audit
  web/routes/          customer app, bank console, public pages, PWA files, docs
  web/views/           layout and components (server-rendered, auto-escaped)
  api/                 partner API v1 and OpenAPI spec
public/                CSS, browser JS
test/flows.test.js     end-to-end tests against a running server
render.yaml            Render blueprint
Dockerfile, docker-compose.yml
```

## Tests

One command runs everything: unit tests on the money math and parsers (`test/unit.test.js`), end-to-end flows through the real pages and API (`test/flows.test.js`), and security and money-safety checks (`test/security.test.js`). The runner builds the app, starts it on a spare port against a throwaway database (wiped first), runs the tests and stops the app.

With only Docker installed:

```bash
docker compose -f docker-compose.test.yml run --rm tests
```

With Node and a local Postgres:

```bash
TEST_DATABASE_URL=postgres://ginplach:ginplach@localhost:5432/ginplach_test npm run test:all
```

The database name must contain "test", because it is wiped. Never point the tests at a deployed server: they sign up an operator with a fixed test password.

`test/security.test.js` states the safe behaviour for each finding of the November 2026 review, so its failures are the open fixes.
