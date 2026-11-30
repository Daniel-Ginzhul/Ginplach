import { config } from '../config';
import { EVENT_TYPES } from '../services/webhooks';

const assetEnum = ['TRY', 'USD', 'XAU', 'USDC', 'BENJI'];
const saveAssetEnum = ['USD', 'XAU', 'USDC', 'BENJI'];
const dec = (example: string, description?: string) => ({ type: 'string', pattern: '^-?\\d+(\\.\\d+)?$', example, ...(description ? { description } : {}) });
const priceStatus = { enum: ['live', 'stale', 'reference'], description: 'live: from a price feed within the last three refresh cycles; stale: from a feed but older; reference: built-in fallback, not a market price' };
const ref = (name: string) => ({ $ref: `#/components/schemas/${name}` });
const json = (schema: any, example?: any) => ({ content: { 'application/json': { schema, ...(example ? { example } : {}) } } });
const ok = (schema: any, description = 'OK', example?: any) => ({ description, ...json(schema, example) });
const ext = { name: 'externalId', in: 'path', required: true, description: 'Your own id for the customer, as sent to POST /customers.', schema: { type: 'string' } };
const errors = { '400': { $ref: '#/components/responses/Error' }, '401': { $ref: '#/components/responses/Error' }, '404': { $ref: '#/components/responses/Error' } };

export function openApiSpec() {
  return {
    openapi: '3.1.0',
    info: {
      title: 'Ginplach Partner API',
      version: '1.0.0',
      description:
        'Embed automatic savings in gold, dollars, USDC and a US Treasury fund token in your own app. ' +
        'Amounts are decimal strings. Lira amounts use a dot as decimal separator ("47.30"). ' +
        'This deployment is a sandbox: deposits and withdrawals move test money and no tokens are issued on Stellar.',
    },
    servers: [{ url: `${config.appUrl}/api/v1` }],
    security: [{ apiKey: [] }],
    tags: [
      { name: 'Prices', description: 'Live prices used for every conversion.' },
      { name: 'Customers', description: 'Link your customers to Ginplach.' },
      { name: 'Transactions', description: 'Send card purchases. Round-ups are worked out automatically.' },
      { name: 'Money', description: 'Deposits, withdrawals and conversions.' },
      { name: 'Rules', description: 'Round-up and scheduled savings rules.' },
      { name: 'Webhooks', description: 'Events we send to your endpoints.' },
    ],
    paths: {
      '/prices': { get: { tags: ['Prices'], summary: 'Current prices', operationId: 'getPrices', responses: { '200': ok(ref('Prices')) } } },
      '/quote': {
        get: {
          tags: ['Prices'],
          summary: 'Quote a conversion without executing it',
          operationId: 'getQuote',
          parameters: [
            { name: 'from', in: 'query', required: true, schema: { enum: assetEnum } },
            { name: 'to', in: 'query', required: true, schema: { enum: assetEnum } },
            { name: 'amount', in: 'query', required: true, schema: dec('1000.00', 'Units of the from asset') },
          ],
          responses: { '200': ok(ref('Quote')), ...errors },
        },
      },
      '/partner': { get: { tags: ['Customers'], summary: 'Your partner account, branding and settings', operationId: 'getPartner', responses: { '200': ok({ type: 'object' }) } } },
      '/customers': {
        post: {
          tags: ['Customers'],
          summary: 'Create or link a customer',
          description: 'Idempotent on external_id. If someone already signed up in the app with this email, the record is linked instead of duplicated. Customers set their own password when they sign up in the app with the same email.',
          operationId: 'upsertCustomer',
          requestBody: { required: true, ...json(ref('CustomerInput'), { external_id: 'cust_10482', email: 'ayse@example.com', full_name: 'Ayşe Yılmaz' }) },
          responses: { '201': ok(ref('Customer'), 'Created'), '200': ok(ref('Customer'), 'Already existed, updated'), ...errors, '409': { $ref: '#/components/responses/Error' } },
        },
        get: {
          tags: ['Customers'],
          summary: 'List customers',
          operationId: 'listCustomers',
          parameters: [
            { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100, default: 25 } },
            { name: 'starting_after', in: 'query', description: 'Customer id from the previous page', schema: { type: 'string' } },
          ],
          responses: { '200': ok({ type: 'object', properties: { object: { const: 'list' }, has_more: { type: 'boolean' }, data: { type: 'array', items: ref('Customer') } } }) },
        },
      },
      '/customers/{externalId}': { get: { tags: ['Customers'], summary: 'Customer with balances', operationId: 'getCustomer', parameters: [ext], responses: { '200': ok(ref('Customer')), ...errors } } },
      '/customers/{externalId}/transactions': {
        post: {
          tags: ['Transactions'],
          summary: 'Send card transactions',
          description: 'Up to 1000 per request. Idempotent on each transaction id, so retries are safe. Positive amounts are purchases, negative amounts are refunds (never rounded up). Active round-up rules apply immediately and the change is bought once it reaches your minimum batch.',
          operationId: 'importTransactions',
          parameters: [ext],
          requestBody: {
            required: true,
            ...json(
              { type: 'object', required: ['transactions'], properties: { transactions: { type: 'array', maxItems: 1000, items: ref('TransactionInput') } } },
              { transactions: [{ id: 'tx_88123', amount: '47.30', merchant: 'Starbucks Kadıköy', occurred_at: '2026-11-25T08:14:00+03:00' }] },
            ),
          },
          responses: { '201': ok(ref('TransactionImport'), 'Imported'), ...errors },
        },
        get: { tags: ['Transactions'], summary: 'Recent transactions with their round-ups', operationId: 'listTransactions', parameters: [ext, { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 200 } }], responses: { '200': ok({ type: 'object' }), ...errors } },
      },
      '/customers/{externalId}/activation-link': {
        post: { tags: ['Customers'], summary: 'One-time link (7 days) the customer opens to set their app password. Send it to them yourself; public sign-up with a provisioned email is refused.', operationId: 'createActivationLink', parameters: [ext], responses: { '201': ok({ type: 'object', properties: { object: { const: 'activation_link' }, url: { type: 'string' }, expires_at: { type: 'string', format: 'date-time' } } }), ...errors } },
      },
      '/customers/{externalId}/deposits': {
        post: { tags: ['Money'], summary: 'Add test money (sandbox)', operationId: 'deposit', parameters: [ext], requestBody: { required: true, ...json(ref('CashInput'), { asset: 'TRY', amount: '5000.00' }) }, responses: { '201': ok(ref('Operation')), ...errors } },
      },
      '/customers/{externalId}/withdrawals': {
        post: { tags: ['Money'], summary: 'Withdraw cash to the linked bank account (sandbox)', operationId: 'withdraw', parameters: [ext], requestBody: { required: true, ...json(ref('CashInput')) }, responses: { '201': ok(ref('Operation')), ...errors } },
      },
      '/customers/{externalId}/conversions': {
        post: {
          tags: ['Money'],
          summary: 'Convert between wallets at the live price',
          operationId: 'convert',
          parameters: [ext],
          requestBody: { required: true, ...json({ type: 'object', required: ['from', 'to', 'amount'], properties: { from: { enum: assetEnum }, to: { enum: assetEnum }, amount: dec('1000.00', 'Units of the from asset') } }, { from: 'TRY', to: 'XAU', amount: '1000.00' }) },
          responses: { '201': ok(ref('Operation')), ...errors },
        },
      },
      '/customers/{externalId}/operations': { get: { tags: ['Money'], summary: 'Deposits, withdrawals, conversions and automatic saves', operationId: 'listOperations', parameters: [ext], responses: { '200': ok({ type: 'object', properties: { data: { type: 'array', items: ref('Operation') } } }), ...errors } } },
      '/customers/{externalId}/rules': {
        get: { tags: ['Rules'], summary: 'List rules', operationId: 'listRules', parameters: [ext], responses: { '200': ok({ type: 'object', properties: { data: { type: 'array', items: ref('Rule') } } }), ...errors } },
        post: {
          tags: ['Rules'],
          summary: 'Create a rule',
          operationId: 'createRule',
          parameters: [ext],
          requestBody: { required: true, ...json(ref('RuleInput'), { kind: 'roundup', asset: 'XAU', round_to: '5.00', multiplier: 2 }) },
          responses: { '201': ok(ref('Rule')), ...errors },
        },
      },
      '/customers/{externalId}/rules/{ruleId}': {
        parameters: [ext, { name: 'ruleId', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
        get: { tags: ['Rules'], summary: 'Get a rule', operationId: 'getRule', responses: { '200': ok(ref('Rule')), ...errors } },
        patch: { tags: ['Rules'], summary: 'Update or pause a rule', operationId: 'updateRule', requestBody: { required: true, ...json(ref('RuleInput'), { status: 'paused' }) }, responses: { '200': ok(ref('Rule')), ...errors } },
        delete: { tags: ['Rules'], summary: 'Delete a rule (pending saves are cancelled)', operationId: 'deleteRule', responses: { '204': { description: 'Deleted' }, ...errors } },
      },
      '/webhooks/test': { post: { tags: ['Webhooks'], summary: 'Send a test.ping event to your endpoints', operationId: 'testWebhook', responses: { '202': ok({ type: 'object' }, 'Queued') } } },
    },
    webhooks: Object.fromEntries(
      EVENT_TYPES.map((t) => [
        t,
        {
          post: {
            summary: t,
            parameters: [
              { name: 'Ginplach-Signature', in: 'header', required: true, description: 't=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>" using your endpoint secret>', schema: { type: 'string' } },
              { name: 'Ginplach-Event', in: 'header', schema: { type: 'string' } },
            ],
            requestBody: json(ref('Event')),
            responses: { '200': { description: 'Return any 2xx to acknowledge. Anything else is retried with backoff for about two days.' } },
          },
        },
      ]),
    ),
    components: {
      securitySchemes: { apiKey: { type: 'http', scheme: 'bearer', description: 'Secret key from the partner console, starting gp_sk_' } },
      responses: { Error: { description: 'Error', ...json(ref('Error')) } },
      schemas: {
        Error: { type: 'object', properties: { error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } } } },
        Prices: { type: 'object', properties: { usd_try: dec('42.5000'), stale: { type: 'boolean' }, assets: { type: 'object', additionalProperties: { type: 'object', properties: { try_per_unit: dec('5466.120000'), usd_per_unit: dec('128.600000'), source: { type: 'string' }, reference: { type: 'boolean' }, as_of: { type: 'string', format: 'date-time' }, status: priceStatus, live: { type: 'boolean' }, try_price_status: priceStatus } } } } },
        Quote: { type: 'object', properties: { from_asset: { enum: assetEnum }, to_asset: { enum: assetEnum }, from_amount: dec('1000'), fee: dec('5'), to_amount: dec('0.18203'), rate: dec('0.000182'), spread_bps: { type: 'integer' }, price_status: priceStatus, prices_live: { type: 'boolean' } } },
        CustomerInput: { type: 'object', required: ['external_id', 'email'], properties: { external_id: { type: 'string', maxLength: 64 }, email: { type: 'string', format: 'email' }, full_name: { type: 'string' }, phone: { type: 'string' } } },
        Customer: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            external_id: { type: 'string' },
            email: { type: 'string' },
            full_name: { type: 'string' },
            has_app_login: { type: 'boolean' },
            balances: { type: 'object', properties: Object.fromEntries(assetEnum.map((a) => [a, dec('0.00')])) },
            total_value_try: dec('12430.55'),
            pending_saves: { type: 'array', items: { type: 'object', properties: { asset: { enum: saveAssetEnum }, amount_try: dec('18.40'), count: { type: 'integer' } } } },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        TransactionInput: {
          type: 'object',
          required: ['id', 'amount', 'merchant'],
          properties: {
            id: { type: 'string', description: 'Your unique transaction id' },
            amount: dec('47.30', 'Lira. Positive = purchase, negative = refund'),
            currency: { const: 'TRY' },
            merchant: { type: 'string' },
            category: { type: 'string', description: 'Optional. Worked out from the merchant name if left out.' },
            occurred_at: { type: 'string', format: 'date-time' },
          },
        },
        TransactionImport: { type: 'object', properties: { received: { type: 'integer' }, inserted: { type: 'integer' }, duplicates: { type: 'integer' }, roundups_created: { type: 'integer' }, roundups_total: dec('12.40') } },
        CashInput: { type: 'object', required: ['amount'], properties: { asset: { enum: ['TRY', 'USD'], default: 'TRY' }, amount: dec('5000.00') } },
        Operation: {
          type: 'object',
          properties: {
            id: { type: 'string', format: 'uuid' },
            type: { enum: ['deposit', 'withdrawal', 'conversion', 'auto_save'] },
            from_asset: { enum: assetEnum },
            from_amount: dec('1000'),
            to_asset: { enum: assetEnum },
            to_amount: dec('0.1820'),
            fee: dec('5'),
            rate: dec('0.000182'),
            prices: { type: 'object', description: 'Price snapshot used' },
            source: { enum: ['app', 'api', 'system'] },
            created_at: { type: 'string', format: 'date-time' },
          },
        },
        RuleInput: {
          type: 'object',
          properties: {
            kind: { enum: ['roundup', 'recurring'] },
            asset: { enum: saveAssetEnum },
            round_to: { enum: ['1.00', '5.00', '10.00', '50.00'], description: 'Round-ups: round each purchase up to the next multiple' },
            multiplier: { enum: [1, 2, 3, 5, 10] },
            monthly_cap: { ...dec('500.00'), description: 'Round-ups: optional monthly limit in lira, null for none' },
            amount: { ...dec('250.00'), description: 'Recurring: lira per run' },
            frequency: { enum: ['weekly', 'monthly'] },
            day_of_week: { type: 'integer', minimum: 0, maximum: 6, description: '0 = Sunday' },
            day_of_month: { type: 'integer', minimum: 1, maximum: 28 },
            include_last_30_days: { type: 'boolean', description: 'Round-ups: also apply to purchases from the last 30 days' },
            status: { enum: ['active', 'paused'] },
          },
        },
        Rule: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, kind: { enum: ['roundup', 'recurring'] }, asset: { enum: saveAssetEnum }, status: { enum: ['active', 'paused'] }, round_to: dec('5.00'), multiplier: { type: 'integer' }, monthly_cap: dec('500.00'), amount: dec('250.00'), frequency: { enum: ['weekly', 'monthly'] }, next_run_at: { type: 'string', format: 'date-time' } } },
        Event: { type: 'object', properties: { id: { type: 'string', format: 'uuid' }, type: { enum: [...EVENT_TYPES] }, created: { type: 'string', format: 'date-time' }, data: { type: 'object' } } },
      },
    },
  };
}
