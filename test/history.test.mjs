import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { eventLabel, postexEvents } from '../src/history.js';

test('labels and PostEx history', () => {
  assert.equal(eventLabel('OUT_FOR_DELIVERY'), 'Out for delivery');
  assert.equal(eventLabel('SOMETHING_NEW'), 'Something new');
  const ev = postexEvents({ transactionStatusHistory: [{ transactionStatusMessage: 'PostEx WareHouse', transactionStatusMessageCode: '0003', modifiedDatetime: '2026-12-20 10:00' }, { transactionStatusMessage: 'Delivered', transactionStatusMessageCode: '0005' }] });
  assert.equal(ev[0].time, '2026-12-20 10:00');
  assert.ok(ev[1].delivered);
});

test('history comes from the order and marks the page delivered', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push({ query, variables });
    let data;
    if (query.includes('metaobjectByHandle')) data = { metaobjectByHandle: { status: { value: 'Dispatched' }, order: { value: '#8445' } } };
    else if (query.includes('orders(')) data = { orders: { nodes: [{ name: '#8445', createdAt: '2026-12-16T09:43:54Z', fulfillments: [{ status: 'SUCCESS', createdAt: '2026-12-16T12:00:00Z', trackingInfo: [{ company: 'Daraz DEX', number: 'PK-1', url: 'https://www.dex.com.pk/tracking?references=PK-1' }], events: { nodes: [{ status: 'DELIVERED', happenedAt: '2026-12-19T14:45:08Z' }, { status: 'IN_TRANSIT', happenedAt: '2026-12-16T22:39:05Z' }] } }] }] } };
    else data = { metaobjectUpsert: { userErrors: [] } };
    return new Response(JSON.stringify({ data }));
  };
  const db = { prepare: () => ({ run: async () => ({}), bind: () => ({ first: async () => ({ token: 'tok' }), run: async () => ({}) }) }) };
  const res = await worker.fetch(new Request('https://w.dev/track/history?h=osc-8445-1234abcd', { headers: { origin: 'https://oscello.com' } }), { SHOP: 'x.myshopify.com', API_VERSION: '2026-10', DB: db });
  const j = await res.json();
  assert.equal(res.status, 200, JSON.stringify(j));
  assert.deepEqual(j.events.map((e) => e.text), ['Order placed', 'Handed to Daraz DEX', 'On the way', 'Delivered']);
  assert.ok(calls.some((c) => c.query.includes('metaobjectUpsert')));
});
