// Live tracking history for the customer's tracking page.
// Shopify keeps the courier's updates on the fulfillment (the Daraz DEX app and others send them);
// PostEx parcels also get PostEx's own history when the PostEx token is set.
import { cors } from './address.js';

const LABELS = {
  LABEL_PURCHASED: 'Booked with the courier', LABEL_PRINTED: 'Booked with the courier', CONFIRMED: 'Booked with the courier',
  READY_FOR_PICKUP: 'Ready for courier pickup', CARRIER_PICKED_UP: 'Picked up by the courier', PICKED_UP: 'Picked up by the courier',
  IN_TRANSIT: 'On the way', OUT_FOR_DELIVERY: 'Out for delivery', ATTEMPTED_DELIVERY: 'Delivery attempted',
  DELAYED: 'Delayed', FAILURE: 'Delivery problem', DELIVERED: 'Delivered',
};

export function eventLabel(status) {
  return LABELS[status] || String(status || '').toLowerCase().replace(/_/g, ' ').replace(/^./, (c) => c.toUpperCase());
}

// PostEx history items carry a code, a message and a time; the time key name is not fixed in the guide, so take the first date-like field.
export function postexEvents(dist) {
  return ((dist && dist.transactionStatusHistory) || []).map((h) => {
    const key = Object.keys(h).find((k) => /date|time|updatedat|createdat/i.test(k) && h[k]);
    return { time: key ? h[key] : null, text: h.transactionStatusMessage || h.transactionStatusMessageCode || '', delivered: h.transactionStatusMessageCode === '0005' };
  }).filter((e) => e.text);
}

function reply(request, obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', 'cache-control': 'public, max-age=300', ...cors(request) } });
}

export async function trackingHistory(request, env, gql) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(request) });
  const handle = new URL(request.url).searchParams.get('h') || '';
  if (!/^osc-\d{1,10}-[0-9a-f]{8}$/.test(handle)) return reply(request, { error: 'This tracking link is not valid.' }, 400);

  const t = await gql(env, `query($h: MetaobjectHandleInput!) { metaobjectByHandle(handle: $h) {
      status: field(key: "status") { value } order: field(key: "order_name") { value } } }`,
    { h: { type: 'order_tracker', handle } });
  const m = t.metaobjectByHandle;
  if (!m || !m.order || !m.order.value) return reply(request, { error: 'This tracking link is not valid.' }, 404);
  const name = m.order.value.startsWith('#') ? m.order.value : `#${m.order.value}`;

  const o = await gql(env, `query($q: String!) { orders(first: 1, query: $q) { nodes { name createdAt
      fulfillments { status createdAt trackingInfo { company number url }
        events(first: 50) { nodes { status happenedAt message city } } } } } }`, { q: `name:${name}` });
  const order = o.orders.nodes.find((n) => n.name === name);
  if (!order) return reply(request, { events: [] });

  const events = [{ time: order.createdAt, text: 'Order placed' }];
  let courier = null;
  for (const f of order.fulfillments.filter((x) => x.status === 'SUCCESS')) {
    const ti = f.trackingInfo[0] || {};
    courier = { company: ti.company || '', number: ti.number || '', url: ti.url || '' };
    events.push({ time: f.createdAt, text: ti.company ? `Handed to ${ti.company}` : 'Handed to the courier' });
    for (const e of f.events.nodes) {
      events.push({ time: e.happenedAt, text: eventLabel(e.status) + (e.city ? ` · ${e.city}` : ''), delivered: e.status === 'DELIVERED' });
    }
  }

  if (courier && /postex/i.test(courier.company) && courier.number && env.POSTEX_TOKEN) {
    try {
      const res = await fetch(env.POSTEX_TRACK_URL.replace('{cn}', encodeURIComponent(courier.number)), { headers: { token: env.POSTEX_TOKEN } });
      if (res.ok) events.push(...postexEvents((await res.json()).dist).map((e) => ({ ...e, text: `PostEx: ${e.text}` })));
    } catch (err) { console.error('PostEx history', err.message); }
  }

  // Keep the page's step in line with the courier.
  const status = m.status && m.status.value;
  if (events.some((e) => e.delivered) && status !== 'Delivered' && status !== 'Cancelled') {
    await gql(env, `mutation($h: MetaobjectHandleInput!, $m: MetaobjectUpsertInput!) { metaobjectUpsert(handle: $h, metaobject: $m) { userErrors { message } } }`,
      { h: { type: 'order_tracker', handle }, m: { fields: [{ key: 'status', value: 'Delivered' }] } });
  }

  events.sort((a, b) => (a.time ? Date.parse(a.time) : 0) - (b.time ? Date.parse(b.time) : 0));
  return reply(request, { courier, events: events.map(({ time, text }) => ({ time, text })) });
}
