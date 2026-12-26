import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

const secret = 'test-secret';
let tokenRow = { token: 'tok' };
const saved = [];
const db = { prepare: (sql) => ({ run: async () => ({}), bind: (...a) => ({ first: async () => tokenRow, run: async () => { saved.push({ sql, a }); return {}; } }) }) };
const env = { SHOP: 'amin04-qp.myshopify.com', API_VERSION: '2026-10', SHOPIFY_CLIENT_SECRET: secret, TRACK_BASE: 'https://oscello.com/pages/track/', DB: db };

async function sign(body) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))).toString('base64');
}

test('new order creates its tracking page and saves the link', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push({ url, query, variables });
    const data = query.includes('metaobjectUpsert') ? { metaobjectUpsert: { metaobject: { id: 'x' }, userErrors: [] } } : { metafieldsSet: { userErrors: [] } };
    return new Response(JSON.stringify({ data }));
  };
  const order = { name: '#8475', order_number: 8475, financial_status: 'pending', phone: '+92 312 6943683', admin_graphql_api_id: 'gid://shopify/Order/1',
    customer: { first_name: 'Umair' }, shipping_address: { city: 'Lahore' }, line_items: [{ title: 'Cat Paw Gloves', variant_title: 'Pink', quantity: 1 }] };
  const body = JSON.stringify(order);
  const res = await worker.fetch(new Request('https://w.dev/webhooks', { method: 'POST', body,
    headers: { 'X-Shopify-Hmac-Sha256': await sign(body), 'X-Shopify-Topic': 'orders/create' } }), env);
  assert.equal(res.status, 200);
  assert.equal(calls[0].variables.h.handle, 'osc-8475-5a1f2d6a');
  const f = Object.fromEntries(calls[0].variables.m.fields.map((x) => [x.key, x.value]));
  assert.deepEqual(f, { order_name: '#8475', first_name: 'Umair', status: 'Confirmation pending', city: 'Lahore', address: 'Lahore', items: 'Cat Paw Gloves (Pink) × 1' });
  assert.equal(calls[1].variables.m[0].value, 'https://oscello.com/pages/track/osc-8475-5a1f2d6a');
});

test('a webhook with a wrong signature is refused', async () => {
  const res = await worker.fetch(new Request('https://w.dev/webhooks', { method: 'POST', body: '{}',
    headers: { 'X-Shopify-Hmac-Sha256': 'bad', 'X-Shopify-Topic': 'orders/create' } }), env);
  assert.equal(res.status, 401);
});

test('fulfillment marks the page dispatched with the PostEx link', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push({ query, variables });
    if (query.includes('order(id')) return new Response(JSON.stringify({ data: { order: { name: '#8475', phone: '03126943683' } } }));
    return new Response(JSON.stringify({ data: { metaobjectUpsert: { metaobject: { id: 'x' }, userErrors: [] } } }));
  };
  const body = JSON.stringify({ order_id: 1, tracking_number: '27476410002032', tracking_company: 'PostEx' });
  const res = await worker.fetch(new Request('https://w.dev/webhooks', { method: 'POST', body,
    headers: { 'X-Shopify-Hmac-Sha256': await sign(body), 'X-Shopify-Topic': 'fulfillments/create' } }), env);
  assert.equal(res.status, 200);
  const up = calls[1].variables;
  assert.equal(up.h.handle, 'osc-8475-5a1f2d6a');
  const f = Object.fromEntries(up.m.fields.map((x) => [x.key, x.value]));
  assert.equal(f.status, 'Dispatched');
  assert.equal(f.courier_url, 'https://postex.pk/tracking?cn=27476410002032');
});

test('an expired token is refreshed before calling Shopify', async () => {
  tokenRow = { token: 'old', refresh_token: 'r1', expires_at: Date.now() - 1000 };
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(String(url));
    if (String(url).endsWith('/admin/oauth/access_token')) {
      const b = JSON.parse(init.body);
      assert.equal(b.grant_type, 'refresh_token');
      assert.equal(b.refresh_token, 'r1');
      return new Response(JSON.stringify({ access_token: 'new', expires_in: 3600, refresh_token: 'r2', refresh_token_expires_in: 7776000 }));
    }
    assert.equal(init.headers['X-Shopify-Access-Token'], 'new');
    return new Response(JSON.stringify({ data: { order: { name: '#1', phone: '03001234567' }, metaobjectUpsert: { metaobject: { id: 'x' }, userErrors: [] } } }));
  };
  const body = JSON.stringify({ order_id: 1, tracking_number: '1', tracking_company: 'TCS' });
  const res = await worker.fetch(new Request('https://w.dev/webhooks', { method: 'POST', body,
    headers: { 'X-Shopify-Hmac-Sha256': await sign(body), 'X-Shopify-Topic': 'fulfillments/create' } }), env);
  assert.equal(res.status, 200);
  assert.ok(seen[0].endsWith('/admin/oauth/access_token'));
  assert.ok(saved.some((x) => x.a.includes('new') && x.a.includes('r2')));
  tokenRow = { token: 'tok' };
});
