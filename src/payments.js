// Rs 100 advance: the customer uploads the payment screenshot on their tracking page,
// the owner checks it in Oscello Helper → Payments and confirms with one tap.
// Screenshots are kept in the app's own database (D1), one per order.
import { cors } from './address.js';

const HANDLE = /^osc-\d{1,10}-[0-9a-f]{8}$/;
const MAX_IMAGE = 1_600_000; // characters of the data URL (about 1.2 MB picture)
const MAX_UPLOADS = 6;

async function table(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS payments (
    id INTEGER PRIMARY KEY AUTOINCREMENT, handle TEXT UNIQUE NOT NULL, order_name TEXT NOT NULL,
    kind TEXT NOT NULL, note TEXT, img TEXT NOT NULL, img_hash TEXT NOT NULL, status TEXT NOT NULL,
    uploads INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`).run();
}

function reply(request, obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json', ...cors(request) } });
}

async function sha(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function tracker(env, gql, handle) {
  const t = await gql(env, `query($h: MetaobjectHandleInput!) { metaobjectByHandle(handle: $h) {
      status: field(key: "status") { value } order: field(key: "order_name") { value } } }`,
    { h: { type: 'order_tracker', handle } });
  const m = t.metaobjectByHandle;
  if (!m || !m.order || !m.order.value) return null;
  const name = m.order.value.startsWith('#') ? m.order.value : `#${m.order.value}`;
  return { status: (m.status && m.status.value) || '', order: name };
}

async function orderId(env, gql, name) {
  const o = await gql(env, `query($q: String!) { orders(first: 1, query: $q) { nodes { id name } } }`, { q: `name:${name}` });
  const n = o.orders.nodes.find((x) => x.name === name);
  return n ? n.id : null;
}

// ---------- customer side: /track/payment ----------
export async function customerPayment(request, env, gql) {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(request) });
  await table(env);
  if (request.method === 'GET') {
    const h = new URL(request.url).searchParams.get('h') || '';
    if (!HANDLE.test(h)) return reply(request, { error: 'This tracking link is not valid.' }, 400);
    const row = await env.DB.prepare('SELECT kind, status, created_at FROM payments WHERE handle = ?').bind(h).first();
    const out = row ? { state: row.status, kind: row.kind, at: row.created_at } : { state: 'none' };
    // order amounts for the "remaining" and "free delivery" lines on the tracking page
    try {
      const t = await tracker(env, gql, h);
      if (t) {
        const o = await gql(env, `query($q: String!) { orders(first: 1, query: $q) { nodes { name
            totalPriceSet { shopMoney { amount } } totalShippingPriceSet { shopMoney { amount } } } } }`, { q: `name:${t.order}` });
        const n = o.orders.nodes.find((x) => x.name === t.order);
        if (n) out.amounts = { total: Number(n.totalPriceSet.shopMoney.amount), shipping: Number(n.totalShippingPriceSet.shopMoney.amount) };
      }
    } catch {}
    return reply(request, out);
  }
  if (request.method !== 'POST') return reply(request, { error: 'Not allowed' }, 405);

  let b;
  try { b = await request.json(); } catch { return reply(request, { error: 'Please try again.' }, 400); }
  const handle = String(b.handle || '');
  if (!HANDLE.test(handle)) return reply(request, { error: 'This tracking link is not valid.' }, 400);
  const kind = b.kind === 'full' ? 'full' : '100';
  const note = String(b.note || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  const img = String(b.image || '');
  if (!/^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$/.test(img)) return reply(request, { error: 'Please choose a screenshot (photo) to upload.' }, 400);
  if (img.length > MAX_IMAGE) return reply(request, { error: 'This picture is too big. Please upload a normal screenshot.' }, 400);

  const t = await tracker(env, gql, handle);
  if (!t) return reply(request, { error: 'This tracking link is not valid.' }, 404);
  if (/cancel/i.test(t.status)) return reply(request, { error: 'This order was cancelled.' }, 409);

  const old = await env.DB.prepare('SELECT status, uploads FROM payments WHERE handle = ?').bind(handle).first();
  if (old && (old.status === 'p100' || old.status === 'full')) return reply(request, { error: 'Your payment is already confirmed. Thank you!' }, 409);
  if (old && old.uploads >= MAX_UPLOADS) return reply(request, { error: 'Too many uploads. Please send the screenshot on WhatsApp.' }, 429);

  const hash = await sha(img);
  if (old) {
    await env.DB.prepare(`UPDATE payments SET kind = ?, note = ?, img = ?, img_hash = ?, status = 'waiting', uploads = uploads + 1, updated_at = datetime('now') WHERE handle = ?`)
      .bind(kind, note, img, hash, handle).run();
  } else {
    await env.DB.prepare(`INSERT INTO payments (handle, order_name, kind, note, img, img_hash, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'waiting', datetime('now'), datetime('now'))`)
      .bind(handle, t.order, kind, note, img, hash).run();
  }
  try {
    const id = await orderId(env, gql, t.order);
    if (id) await gql(env, `mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`, { id, t: ['payment-uploaded'] });
  } catch (e) { console.error('payment tag', e.message); }
  return reply(request, { ok: true, state: 'waiting' });
}

// ---------- owner side: /api/payments* (Oscello Helper) ----------
const money = (v) => Math.round(Number(v) || 0);

export async function ownerPayments(request, env, gql, url, json) {
  await table(env);
  if (url.pathname === '/api/payments/image') {
    const row = await env.DB.prepare('SELECT img FROM payments WHERE id = ?').bind(Number(url.searchParams.get('id'))).first();
    return row ? json({ image: row.img }) : json({ error: 'Not found' }, 404);
  }

  if (url.pathname === '/api/payments' && request.method === 'GET') {
    const day = url.searchParams.get('day') || '';
    const only = url.searchParams.get('status') || '';
    let sql = `SELECT id, handle, order_name, kind, note, img_hash, status, uploads, created_at, updated_at FROM payments`;
    const where = []; const args = [];
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) { where.push(`date(created_at, '+5 hours') = ?`); args.push(day); }
    if (only === 'waiting') where.push(`status = 'waiting'`);
    if (where.length) sql += ' WHERE ' + where.join(' AND ');
    sql += ' ORDER BY id DESC LIMIT 100';
    const rows = (await env.DB.prepare(sql).bind(...args).all()).results || [];

    // same screenshot used on another order = probably fake or reused
    const hashes = [...new Set(rows.map((r) => r.img_hash))];
    const dups = {};
    for (const h of hashes) {
      const others = (await env.DB.prepare('SELECT order_name FROM payments WHERE img_hash = ? ORDER BY id').bind(h).all()).results || [];
      if (others.length > 1) dups[h] = others.map((o) => o.order_name);
    }

    // order details from Shopify
    const info = {};
    const names = [...new Set(rows.map((r) => r.order_name))];
    for (let i = 0; i < names.length; i += 25) {
      const q = names.slice(i, i + 25).map((n) => `name:${n}`).join(' OR ');
      const d = await gql(env, `query($q: String!) { orders(first: 25, query: $q) { nodes { name
          customer { firstName } shippingAddress { firstName city }
          totalPriceSet { shopMoney { amount } } totalOutstandingSet { shopMoney { amount } } displayFinancialStatus } } }`, { q });
      for (const o of d.orders.nodes) info[o.name] = o;
    }
    const waiting = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM payments WHERE status = 'waiting'`).first()).n;
    return json({
      waiting,
      rows: rows.map((r) => {
        const o = info[r.order_name] || {};
        const ship = o.shippingAddress || {};
        return {
          id: r.id, order: r.order_name, handle: r.handle, kind: r.kind, note: r.note || '', status: r.status, uploads: r.uploads,
          at: r.updated_at, name: (o.customer && o.customer.firstName) || ship.firstName || '', city: ship.city || '',
          total: o.totalPriceSet ? money(o.totalPriceSet.shopMoney.amount) : null,
          due: o.totalOutstandingSet ? money(o.totalOutstandingSet.shopMoney.amount) : null,
          paid: o.displayFinancialStatus || '',
          sameAs: (dups[r.img_hash] || []).filter((n) => n !== r.order_name),
        };
      }),
    });
  }

  if (url.pathname === '/api/payments/apply' && request.method === 'POST') {
    const b = await request.json();
    const action = b.action;
    if (!['p100', 'full', 'fake', 'waiting', 'delete'].includes(action)) return json({ error: 'Unknown action' }, 400);
    const ids = (Array.isArray(b.ids) ? b.ids : []).map(Number).filter(Boolean).slice(0, 50);
    const results = [];
    for (const id of ids) {
      const row = await env.DB.prepare('SELECT * FROM payments WHERE id = ?').bind(id).first();
      if (!row) { results.push({ id, ok: false, error: 'Not found' }); continue; }
      let warn = '';
      try {
        if (action === 'delete') {
          // Removes only our record of the screenshot. Payments already recorded in Shopify stay as they are.
          await env.DB.prepare('DELETE FROM payments WHERE id = ?').bind(id).run();
          try {
            const g = await orderId(env, gql, row.order_name);
            if (g) await gql(env, `mutation($id: ID!, $t: [String!]!) { tagsRemove(id: $id, tags: $t) { userErrors { message } } }`, { id: g, t: ['payment-uploaded'] });
          } catch {}
          results.push({ id, ok: true });
          continue;
        }
        const gid = await orderId(env, gql, row.order_name);
        if (!gid) throw new Error('Order not found in Shopify');
        if (action === 'p100' || action === 'full') {
          if (row.status === 'p100' || row.status === 'full') throw new Error('Already confirmed');
          if (action === 'p100') {
            // Shopify only lets Plus stores record a part payment through the API, so the advance goes in the order note
            // (with the amount the courier should collect) and the advance-100 tag instead.
            const o = (await gql(env, `query($id: ID!) { order(id: $id) { note totalOutstandingSet { shopMoney { amount } } } }`, { id: gid })).order;
            const due = Math.max(0, Math.round(Number(o.totalOutstandingSet.shopMoney.amount)) - 100);
            const line = `Rs 100 advance received by Easypaisa / NayaPay. Courier collects Rs ${due}.`;
            if (!(o.note || '').includes('Rs 100 advance received')) {
              const r = await gql(env, `mutation($i: OrderInput!) { orderUpdate(input: $i) { userErrors { message } } }`,
                { i: { id: gid, note: o.note ? `${o.note}\n${line}` : line } });
              const e = r.orderUpdate.userErrors; if (e.length) throw new Error(e.map((x) => x.message).join('; '));
            }
            // Take the Rs 100 off what the courier collects: an order edit with a Rs 100 line discount.
            try {
              await takeAdvanceOff(env, gql, gid, Number(o.totalOutstandingSet.shopMoney.amount));
            } catch (err) {
              warn = /access|scope|denied/i.test(err.message)
                ? 'Confirmed and noted, but Shopify still shows the full amount: the app needs the write_order_edits permission (new app version + reauth).'
                : `Confirmed and noted, but the Rs 100 could not be taken off the order: ${err.message.slice(0, 120)}`;
            }
          } else {
            const r = await gql(env, `mutation($i: OrderMarkAsPaidInput!) { orderMarkAsPaid(input: $i) { userErrors { message } } }`, { i: { id: gid } });
            const e = r.orderMarkAsPaid.userErrors; if (e.length) throw new Error(e.map((x) => x.message).join('; '));
          }
          await gql(env, `mutation($h: MetaobjectHandleInput!, $m: MetaobjectUpsertInput!) { metaobjectUpsert(handle: $h, metaobject: $m) { userErrors { message } } }`,
            { h: { type: 'order_tracker', handle: row.handle }, m: { fields: [{ key: 'status', value: 'Confirmed' }] } });
          await gql(env, `mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`,
            { id: gid, t: action === 'p100' ? ['advance-100'] : (row.kind === 'full' ? ['paid-in-full', 'free-delivery'] : ['paid-in-full']) });
        } else if (action === 'fake') {
          if (row.status !== 'waiting') throw new Error('Only waiting screenshots can be rejected');
          await gql(env, `mutation($id: ID!, $t: [String!]!) { tagsAdd(id: $id, tags: $t) { userErrors { message } } }`, { id: gid, t: ['payment-rejected'] });
        }
        await env.DB.prepare(`UPDATE payments SET status = ?, updated_at = datetime('now') WHERE id = ?`).bind(action, id).run();
        results.push(warn ? { id, ok: true, warn } : { id, ok: true });
      } catch (e) {
        results.push({ id, ok: false, error: e.message.slice(0, 200) });
      }
    }
    return json({ results });
  }
  return json({ error: 'Not found' }, 404);
}

// Shopify lets only Plus stores record a part payment through the API, so the advance is taken off the order
// with an order edit: a Rs 100 discount on one line, named as the advance. Checked before it is saved.
export async function takeAdvanceOff(env, gql, orderGid, outstanding) {
  const b = (await gql(env, `mutation($id: ID!) { orderEditBegin(id: $id) { calculatedOrder { id lineItems(first: 50) { nodes { id quantity } } } userErrors { message } } }`, { id: orderGid })).orderEditBegin;
  if (b.userErrors.length) throw new Error(b.userErrors.map((x) => x.message).join('; '));
  const lines = b.calculatedOrder.lineItems.nodes.filter((l) => l.quantity > 0);
  if (!lines.length) throw new Error('No items on the order');
  const line = lines.find((l) => l.quantity === 1) || lines[0];
  const each = line.quantity === 1 ? '100' : (100 / line.quantity).toFixed(2);
  const d = (await gql(env, `mutation($id: ID!, $l: ID!, $a: Decimal!) { orderEditAddLineItemDiscount(id: $id, lineItemId: $l,
    discount: { fixedValue: { amount: $a, currencyCode: PKR }, description: "Rs 100 advance paid (Easypaisa / NayaPay)" }) {
    calculatedOrder { totalOutstandingSet { shopMoney { amount } } } userErrors { message } } }`, { id: b.calculatedOrder.id, l: line.id, a: each })).orderEditAddLineItemDiscount;
  if (d.userErrors.length) throw new Error(d.userErrors.map((x) => x.message).join('; '));
  const after = Number(d.calculatedOrder.totalOutstandingSet.shopMoney.amount);
  if (Math.abs(outstanding - after - 100) > 1) throw new Error(`the edit would take off Rs ${Math.round(outstanding - after)}, not Rs 100, so it was not saved`);
  const c = (await gql(env, `mutation($id: ID!) { orderEditCommit(id: $id, notifyCustomer: false, staffNote: "Rs 100 advance received by Easypaisa / NayaPay") { userErrors { message } } }`, { id: b.calculatedOrder.id })).orderEditCommit;
  if (c.userErrors.length) throw new Error(c.userErrors.map((x) => x.message).join('; '));
  return after;
}
