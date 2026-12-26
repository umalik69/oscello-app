// Address change from the customer's tracking page (oscello.com/pages/track/<handle>).
// The handle in the link is the customer's key: it holds the order number and a code made from their phone number.
import { checkAddressInput, canEditAddress, addressLines, formatAddress } from './lib.js';

const ALLOWED = ['https://oscello.com', 'https://www.oscello.com', 'https://amin04-qp.myshopify.com'];
const MAX_EDITS = 5;

export function cors(request) {
  const origin = request.headers.get('origin') || '';
  return {
    'access-control-allow-origin': ALLOWED.includes(origin) ? origin : ALLOWED[0],
    'access-control-allow-methods': 'POST, OPTIONS',
    'access-control-allow-headers': 'content-type',
    'vary': 'origin',
  };
}

function reply(request, obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...cors(request) } });
}

async function editCount(env, handle) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS address_edits (handle TEXT PRIMARY KEY, count INTEGER NOT NULL, updated_at TEXT)').run();
  const row = await env.DB.prepare('SELECT count FROM address_edits WHERE handle = ?').bind(handle).first();
  return row ? row.count : 0;
}

export async function changeAddress(request, env, gql) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(request) });
  if (request.method !== 'POST') return reply(request, { error: 'Not allowed' }, 405);
  let body;
  try { body = await request.json(); } catch { return reply(request, { error: 'Please try again.' }, 400); }
  const input = checkAddressInput(body);
  if (input.error) return reply(request, input, 400);

  const used = await editCount(env, input.handle);
  if (used >= MAX_EDITS) return reply(request, { error: 'The address was changed too many times. Please message us on WhatsApp.' }, 429);

  const t = await gql(env, `query($h: MetaobjectHandleInput!) { metaobjectByHandle(handle: $h) {
      status: field(key: "status") { value } order: field(key: "order_name") { value } } }`,
    { h: { type: 'order_tracker', handle: input.handle } });
  const m = t.metaobjectByHandle;
  if (!m || !m.order || !m.order.value) return reply(request, { error: 'This tracking link is not valid.' }, 404);
  if (!canEditAddress(m.status && m.status.value)) {
    return reply(request, { error: 'Your parcel is already packed, so the address can no longer be changed here. Please message us on WhatsApp.' }, 409);
  }

  const name = m.order.value.startsWith('#') ? m.order.value : `#${m.order.value}`;
  const o = await gql(env, `query($q: String!) { orders(first: 1, query: $q) { nodes { id name
      displayFulfillmentStatus cancelledAt
      shippingAddress { firstName lastName phone company countryCode provinceCode province zip } } } }`,
    { q: `name:${name}` });
  const order = o.orders.nodes.find((n) => n.name === name);
  if (!order) return reply(request, { error: 'We could not find this order. Please message us on WhatsApp.' }, 404);
  if (order.cancelledAt || order.displayFulfillmentStatus === 'FULFILLED') {
    return reply(request, { error: 'This order can no longer be changed here. Please message us on WhatsApp.' }, 409);
  }

  const old = order.shippingAddress || {};
  const lines = addressLines(input);
  const shippingAddress = {
    firstName: old.firstName || undefined, lastName: old.lastName || undefined, phone: old.phone || undefined,
    company: old.company || undefined, countryCode: old.countryCode || 'PK', provinceCode: old.provinceCode || undefined,
    zip: old.zip || undefined, ...lines,
  };
  const u = await gql(env, `mutation($i: OrderInput!) { orderUpdate(input: $i) { order { id } userErrors { field message } } }`,
    { i: { id: order.id, shippingAddress } });
  if (u.orderUpdate.userErrors.length) throw new Error(`Address: ${JSON.stringify(u.orderUpdate.userErrors)}`);
  await gql(env, `mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`,
    { id: order.id, t: ['address-updated'] });

  const address = formatAddress({ ...lines, province: old.province });
  const s = await gql(env, `mutation($h: MetaobjectHandleInput!, $m: MetaobjectUpsertInput!) {
      metaobjectUpsert(handle: $h, metaobject: $m) { userErrors { message } } }`,
    { h: { type: 'order_tracker', handle: input.handle }, m: { fields: [{ key: 'address', value: address }, { key: 'city', value: lines.city }] } });
  if (s.metaobjectUpsert.userErrors.length) throw new Error(`Tracker: ${JSON.stringify(s.metaobjectUpsert.userErrors)}`);

  await env.DB.prepare(`INSERT INTO address_edits (handle, count, updated_at) VALUES (?, 1, datetime('now'))
    ON CONFLICT(handle) DO UPDATE SET count = count + 1, updated_at = datetime('now')`).bind(input.handle).run();
  return reply(request, { ok: true, order: name, address, city: lines.city });
}
