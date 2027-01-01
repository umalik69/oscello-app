import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';

// tiny in-memory stand-in for D1, enough for the payments table
function fakeDB() {
  const rows = [];
  let id = 0;
  return {
    rows,
    prepare(sql) {
      const run = (args) => {
        if (/^CREATE/.test(sql)) return {};
        if (/^INSERT INTO payments/.test(sql)) { const [handle, order_name, kind, note, img, img_hash] = args; rows.push({ id: ++id, handle, order_name, kind, note, img, img_hash, status: 'waiting', uploads: 1, created_at: '2026-12-27 09:00:00', updated_at: '2026-12-27 09:00:00' }); return {}; }
        if (/^UPDATE payments SET kind/.test(sql)) { const r = rows.find((x) => x.handle === args[4]); Object.assign(r, { kind: args[0], note: args[1], img: args[2], img_hash: args[3], status: 'waiting', uploads: r.uploads + 1 }); return {}; }
        if (/^UPDATE payments SET status/.test(sql)) { const r = rows.find((x) => x.id === args[1]); r.status = args[0]; return {}; }
        return {};
      };
      const first = (args) => {
        if (/WHERE handle = \?/.test(sql)) return rows.find((x) => x.handle === args[0]) || null;
        if (/WHERE id = \?/.test(sql)) return rows.find((x) => x.id === args[0]) || null;
        if (/COUNT/.test(sql)) return { n: rows.filter((x) => x.status === 'waiting').length };
        if (/shop_tokens|token/.test(sql)) return { token: 'tok' };
        return { token: 'tok' };
      };
      const all = (args) => {
        if (/WHERE img_hash = \?/.test(sql)) return { results: rows.filter((x) => x.img_hash === args[0]) };
        return { results: rows.slice().reverse() };
      };
      const api = (args = []) => ({ run: async () => run(args), first: async () => first(args), all: async () => all(args) });
      return { ...api(), bind: (...args) => api(args) };
    },
  };
}

const IMG = 'data:image/jpeg;base64,' + 'A'.repeat(200);
test('customer uploads a screenshot; owner confirms Rs 100', async () => {
  const DB = fakeDB();
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push(query);
    let data;
    if (query.includes('metaobjectByHandle')) data = { metaobjectByHandle: { status: { value: 'Confirmation pending' }, order: { value: '#8479' } } };
    else if (query.includes('orders(first: 1')) data = { orders: { nodes: [{ id: 'gid://shopify/Order/9', name: '#8479' }] } };
    else if (query.includes('orders(first: 25')) data = { orders: { nodes: [{ name: '#8479', customer: { firstName: 'Mushtaq' }, shippingAddress: { city: 'Buner' }, totalPriceSet: { shopMoney: { amount: '999.0' } }, totalOutstandingSet: { shopMoney: { amount: '999.0' } }, displayFinancialStatus: 'PENDING' }] } };
    else if (query.includes('order(id: $id) { note')) data = { order: { note: 'Call before delivery', totalOutstandingSet: { shopMoney: { amount: '999.0' } } } };
    else if (query.includes('orderUpdate')) data = { orderUpdate: { userErrors: [] } };
    else if (query.includes('orderEditBegin')) data = { orderEditBegin: { calculatedOrder: { id: 'co1', lineItems: { nodes: [{ id: 'l2', quantity: 2 }, { id: 'l1', quantity: 1 }] } }, userErrors: [] } };
    else if (query.includes('orderEditAddLineItemDiscount')) data = { orderEditAddLineItemDiscount: { calculatedOrder: { totalOutstandingSet: { shopMoney: { amount: '899.0' } } }, userErrors: [] } };
    else if (query.includes('orderEditCommit')) data = { orderEditCommit: { userErrors: [] } };
    else if (query.includes('tagsAdd')) data = { tagsAdd: { userErrors: [] } };
    else data = { metaobjectUpsert: { userErrors: [] } };
    return new Response(JSON.stringify({ data }));
  };
  const env = { SHOP: 'x.myshopify.com', API_VERSION: '2026-10', SHOPIFY_CLIENT_SECRET: 's', DB };
  const up = await worker.fetch(new Request('https://w.dev/track/payment', { method: 'POST', headers: { origin: 'https://oscello.com' }, body: JSON.stringify({ handle: 'osc-8479-35e37210', kind: '100', note: 'Ali 0300', image: IMG }) }), env);
  assert.equal(up.status, 200, await up.clone().text());
  assert.equal(DB.rows[0].order_name, '#8479');
  const st = await (await worker.fetch(new Request('https://w.dev/track/payment?h=osc-8479-35e37210'), env)).json();
  assert.equal(st.state, 'waiting');
  const bad = await worker.fetch(new Request('https://w.dev/track/payment', { method: 'POST', body: JSON.stringify({ handle: 'osc-8479-35e37210', image: 'nope' }) }), env);
  assert.equal(bad.status, 400);
});

test('payments are owner-only', async () => {
  const r = await worker.fetch(new Request('https://w.dev/api/payments'), { SHOP: 'x.myshopify.com', SHOPIFY_CLIENT_SECRET: 's', DB: fakeDB() });
  assert.equal(r.status, 401);
});

test('owner lists and confirms Rs 100 (order note + Confirmed)', async () => {
  const { makeSession } = await import('../src/lib.js');
  const DB = fakeDB();
  DB.rows.push({ id: 1, handle: 'osc-8479-35e37210', order_name: '#8479', kind: '100', note: '', img: IMG, img_hash: 'h1', status: 'waiting', uploads: 1, created_at: 'x', updated_at: 'x' });
  DB.rows.push({ id: 2, handle: 'osc-8480-11111111', order_name: '#8480', kind: '100', note: '', img: IMG, img_hash: 'h1', status: 'waiting', uploads: 1, created_at: 'x', updated_at: 'x' });
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push({ query, variables });
    let data;
    if (query.includes('orders(first: 1')) data = { orders: { nodes: [{ id: 'gid://shopify/Order/9', name: variables.q.slice(5) }] } };
    else if (query.includes('orders(first: 25')) data = { orders: { nodes: [{ name: '#8479', customer: { firstName: 'Mushtaq' }, shippingAddress: { city: 'Buner' }, totalPriceSet: { shopMoney: { amount: '999.0' } }, totalOutstandingSet: { shopMoney: { amount: '999.0' } }, displayFinancialStatus: 'PENDING' }] } };
    else if (query.includes('order(id: $id) { note')) data = { order: { note: 'Call before delivery', totalOutstandingSet: { shopMoney: { amount: '999.0' } } } };
    else if (query.includes('orderUpdate')) data = { orderUpdate: { userErrors: [] } };
    else if (query.includes('orderEditBegin')) data = { orderEditBegin: { calculatedOrder: { id: 'co1', lineItems: { nodes: [{ id: 'l2', quantity: 2 }, { id: 'l1', quantity: 1 }] } }, userErrors: [] } };
    else if (query.includes('orderEditAddLineItemDiscount')) data = { orderEditAddLineItemDiscount: { calculatedOrder: { totalOutstandingSet: { shopMoney: { amount: '899.0' } } }, userErrors: [] } };
    else if (query.includes('orderEditCommit')) data = { orderEditCommit: { userErrors: [] } };
    else if (query.includes('tagsAdd')) data = { tagsAdd: { userErrors: [] } };
    else data = { metaobjectUpsert: { userErrors: [] } };
    return new Response(JSON.stringify({ data }));
  };
  const env = { SHOP: 'x.myshopify.com', API_VERSION: '2026-10', SHOPIFY_CLIENT_SECRET: 's', DB };
  const S = await makeSession('s', 'x.myshopify.com');
  const list = await (await worker.fetch(new Request('https://w.dev/api/payments', { headers: { 'x-osc-session': S } }), env)).json();
  assert.equal(list.rows.length, 2);
  assert.deepEqual(list.rows.find((r) => r.id === 1).sameAs, ['#8480']);
  assert.equal(list.rows.find((r) => r.id === 1).due, 999);
  const ap = await (await worker.fetch(new Request('https://w.dev/api/payments/apply', { method: 'POST', headers: { 'x-osc-session': S }, body: JSON.stringify({ ids: [1], action: 'p100' }) }), env)).json();
  assert.ok(ap.results[0].ok, JSON.stringify(ap));
  assert.ok(!calls.some((c) => c.query.includes('orderCreateManualPayment')));
  const up = calls.find((c) => c.query.includes('orderUpdate'));
  const disc = calls.find((c) => c.query.includes('orderEditAddLineItemDiscount'));
  assert.equal(disc.variables.l, 'l1'); assert.equal(disc.variables.a, '100');
  assert.ok(calls.some((c) => c.query.includes('orderEditCommit')));
  assert.ok(!ap.results[0].warn, JSON.stringify(ap));
  assert.equal(up.variables.i.note, 'Call before delivery\nRs 100 advance received by Easypaisa / NayaPay. Courier collects Rs 899.');
  assert.ok(calls.some((c) => c.query.includes('metaobjectUpsert') && c.variables.m.fields[0].value === 'Confirmed'));
  assert.equal(DB.rows[0].status, 'p100');
});
