import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { checkAddressInput, canEditAddress, addressLines, formatAddress } from '../src/lib.js';

test('address input is checked and cleaned', () => {
  assert.ok(checkAddressInput({ handle: 'bad', house: 'abc', area: 'abc', city: 'Lahore' }).error);
  assert.ok(checkAddressInput({ handle: 'osc-8479-35e37210', house: '', area: 'abc', city: 'Lahore' }).error);
  const i = checkAddressInput({ handle: 'osc-8479-35e37210', house: ' House 12,\n Street 4 ', area: 'Model Town', landmark: 'Masjid', city: 'Buner', phone2: '0300-1234567x' });
  assert.equal(i.house, 'House 12, Street 4');
  assert.equal(i.phone2, '0300-1234567');
  assert.deepEqual(addressLines(i), { address1: 'House 12, Street 4', address2: 'Model Town, Near Masjid, Extra phone 0300-1234567', city: 'Buner' });
  assert.equal(formatAddress({ address1: 'A', address2: '', city: 'Lahore', province: 'Punjab' }), 'A\nLahore, Punjab');
});

test('address can change only before dispatch', () => {
  for (const s of ['Confirmation pending', 'Confirmed', 'Received', 'Order placed']) assert.ok(canEditAddress(s));
  for (const s of ['Packed', 'Dispatched', 'Delivered', 'Cancelled']) assert.ok(!canEditAddress(s));
});

function env(count = 0) {
  const db = { prepare: () => ({ run: async () => ({}), bind: () => ({ first: async () => (count ? { count } : { token: 'tok' }), run: async () => ({}) }) }) };
  return { SHOP: 'amin04-qp.myshopify.com', API_VERSION: '2026-10', SHOPIFY_CLIENT_SECRET: 's', DB: db };
}
const body = { handle: 'osc-8479-35e37210', house: 'House 12', area: 'Model Town', landmark: '', city: 'Buner', phone2: '' };
const req = (b) => new Request('https://w.dev/track/address', { method: 'POST', body: JSON.stringify(b), headers: { origin: 'https://oscello.com', 'content-type': 'application/json' } });

test('customer saves a new address before dispatch', async () => {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    calls.push({ query, variables });
    let data;
    if (query.includes('metaobjectByHandle')) data = { metaobjectByHandle: { status: { value: 'Confirmation pending' }, order: { value: '#8479' } } };
    else if (query.includes('orders(')) data = { orders: { nodes: [{ id: 'gid://shopify/Order/9', name: '#8479', displayFulfillmentStatus: 'UNFULFILLED', cancelledAt: null, shippingAddress: { firstName: 'Mushtaq', phone: '+923001112233', countryCode: 'PK', province: 'Khyber Pakhtunkhwa' } }] } };
    else if (query.includes('orderUpdate')) data = { orderUpdate: { order: { id: 'x' }, userErrors: [] } };
    else if (query.includes('tagsAdd')) data = { tagsAdd: { userErrors: [] } };
    else data = { metaobjectUpsert: { userErrors: [] } };
    return new Response(JSON.stringify({ data }));
  };
  const res = await worker.fetch(req(body), env());
  const j = await res.json();
  assert.equal(res.status, 200, JSON.stringify(j));
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://oscello.com');
  const upd = calls.find((c) => c.query.includes('orderUpdate')).variables.i.shippingAddress;
  assert.equal(upd.address1, 'House 12');
  assert.equal(upd.firstName, 'Mushtaq');
  assert.equal(upd.phone, '+923001112233');
  assert.equal(j.address, 'House 12\nModel Town\nBuner, Khyber Pakhtunkhwa');
});

test('address is refused after dispatch and after too many changes', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ data: { metaobjectByHandle: { status: { value: 'Dispatched' }, order: { value: '#8479' } } } }));
  assert.equal((await worker.fetch(req(body), env())).status, 409);
  assert.equal((await worker.fetch(req(body), env(5))).status, 429);
  const pre = await worker.fetch(new Request('https://w.dev/track/address', { method: 'OPTIONS', headers: { origin: 'https://oscello.com' } }), env());
  assert.equal(pre.status, 204);
});
