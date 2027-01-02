// Oscello helper app (Cloudflare Worker)
// - Installs on the Oscello Shopify store (OAuth) and keeps the access token in D1.
// - New order  -> creates its tracking page (order_tracker metaobject) and saves the link on the order.
// - Fulfilled  -> marks the page "Dispatched" with courier, tracking number and live courier link.
// - Cancelled  -> marks the page "Cancelled".
// - Every 3 hours -> asks PostEx for dispatched parcels and marks delivered ones "Delivered".

import {
  trackHandle, orderPhone, orderItems, startStatus, courierUrl, formatAddress,
  verifyWebhook, verifyQuery, validShop, makeSession, checkSession,
} from './lib.js';
import { changeAddress, cors } from './address.js';
import { trackingHistory } from './history.js';
import { customerPayment, ownerPayments } from './payments.js';
import { ownerVisitors, saveClarityDay } from './visitors.js';
import { ownerAbandoned } from './abandoned.js';
import { waReady, sendOrderMessage, lastMessages, getWaSettings, saveWaSettings, sendImage, log as waLog, waStatusWebhook, lastHooks, currentAlert } from './whatsapp.js';
import { voucherPage, checkInput, createVoucher, listVouchers, deleteVoucher, findOrder } from './vouchers.js';

const TOPICS = ['ORDERS_CREATE', 'FULFILLMENTS_CREATE', 'ORDERS_CANCELLED'];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      if (url.pathname === '/') return text('Oscello helper is running.');
      if (url.pathname === '/auth') return await startAuth(url, env);
      if (url.pathname === '/auth/callback') return await finishAuth(url, env);
      if (url.pathname === '/webhooks' && request.method === 'POST') return await webhook(request, env);
      if (url.pathname === '/wa/webhook') return await waStatusWebhook(request, env, url);
      if (url.pathname === '/track/payment') {
        try { return await customerPayment(request, env, gql); } catch (err) {
          console.error(err);
          return new Response(JSON.stringify({ error: 'We could not save it right now. Please try again, or send the screenshot on WhatsApp.' }), { status: 500, headers: { 'content-type': 'application/json', ...cors(request) } });
        }
      }
      if (url.pathname === '/track/go') return await goToTracker(url, env);
      if (url.pathname === '/track/history') {
        try { return await trackingHistory(request, env, gql); } catch (err) {
          console.error(err);
          return new Response(JSON.stringify({ error: 'History is not available right now.' }), { status: 500, headers: { 'content-type': 'application/json', ...cors(request) } });
        }
      }
      if (url.pathname === '/track/address') {
        try { return await changeAddress(request, env, gql); } catch (err) {
          console.error(err);
          return new Response(JSON.stringify({ error: 'We could not save it right now. Please try again or message us on WhatsApp.' }),
            { status: 500, headers: { 'content-type': 'application/json', ...cors(request) } });
        }
      }
      if (url.pathname.startsWith('/api/')) return await adminApi(request, env, url);
      return text('Not found', 404);
    } catch (err) {
      console.error(err);
      // Show the reason so it can be fixed quickly (no secrets are in these messages).
      return text(`Something went wrong:\n${err && err.message ? err.message : err}`, 500);
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(refreshCouriers(env));
    // 18:00 UTC = 11 PM in Pakistan: save the day's Clarity summary (2 of Clarity's 10 calls a day)
    if (new Date(event.scheduledTime || Date.now()).getUTCHours() === 18) {
      ctx.waitUntil(saveClarityDay(env).catch((e) => console.error('Clarity', e.message)));
    }
  },
};

function text(body, status = 200) {
  return new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
}

// ---------- Install (OAuth) ----------

async function startAuth(url, env) {
  const shop = url.searchParams.get('shop') || env.SHOP;
  if (!validShop(shop) || shop !== env.SHOP) return text('This app is only for the Oscello store.', 403);
  // Opened from Shopify admin after install: show the voucher page (or a status page if opened directly).
  if (url.searchParams.get('reauth') !== '1' && (await installed(env, shop))) {
    if (url.searchParams.get('hmac') && (await verifyQuery(url.searchParams, env.SHOPIFY_CLIENT_SECRET))) {
      return fullPage(voucherPage(await makeSession(env.SHOPIFY_CLIENT_SECRET, shop)));
    }
    return statusPage();
  }
  const state = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO oauth_states (state, created_at) VALUES (?, ?)').bind(state, new Date().toISOString()).run();
  const redirect = `${url.origin}/auth/callback`;
  const target = `https://${shop}/admin/oauth/authorize?client_id=${encodeURIComponent(env.SHOPIFY_CLIENT_ID)}` +
    `&scope=${encodeURIComponent(env.SCOPES)}&redirect_uri=${encodeURIComponent(redirect)}&state=${state}`;
  // Inside Shopify admin the app opens in a frame, and Shopify's approval page refuses to load in a frame.
  // So the page sends the whole browser tab there instead.
  return page(`<p>Connecting Oscello helper to your store…</p>
    <p><a href="${target}" target="_top">Continue</a></p>
    <script>window.top.location.href = ${JSON.stringify(target)};</script>`);
}

function fullPage(body) {
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Oscello Vouchers</title></head><body>${body}</body></html>`, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': 'frame-ancestors https://admin.shopify.com https://*.myshopify.com',
    },
  });
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

async function adminApi(request, env, url) {
  const ok = await checkSession(env.SHOPIFY_CLIENT_SECRET, env.SHOP, request.headers.get('x-osc-session'));
  if (!ok) return json({ error: 'Please open Oscello Helper again from Shopify admin.' }, 401);
  try {
    if (url.pathname === '/api/order') {
      const r = await findOrder(env, gql, url.searchParams.get('n'));
      return json(r, r.error ? 404 : 200);
    }
    if (url.pathname === '/api/status') {
      const d = await gql(env, '{ webhookSubscriptions(first: 20) { nodes { topic } } }');
      const missing = [!env.WA_TOKEN && 'token', !env.WA_TEMPLATE && 'template'].filter(Boolean).join(' + ');
      return json({ webhooks: d.webhookSubscriptions.nodes.map((n) => n.topic), postex: !!env.POSTEX_TOKEN,
        wa: { ready: waReady(env), auto: env.WA_AUTO_SEND === 'on', missing, last: await lastMessages(env), hooks: await lastHooks(env), alert: await currentAlert(env),
          reports: { secret: !!env.WA_APP_SECRET, token: !!env.WA_VERIFY_TOKEN } } });
    }
    if (url.pathname === '/api/webhooks' && request.method === 'POST') {
      const errors = await registerWebhooks(env, `${url.origin}/webhooks`);
      const d = await gql(env, '{ webhookSubscriptions(first: 20) { nodes { topic } } }');
      return json({ errors, webhooks: d.webhookSubscriptions.nodes.map((n) => n.topic) });
    }
    if (url.pathname === '/api/wa-subscribe') {
      // Meta sends real delivery reports only if the WhatsApp Business Account is subscribed to this app.
      if (!env.WA_TOKEN || !env.WA_BUSINESS_ACCOUNT_ID) return json({ error: 'WA_TOKEN or WA_BUSINESS_ACCOUNT_ID is missing.' }, 400);
      const base = `https://graph.facebook.com/${env.WA_API_VERSION || 'v23.0'}/${env.WA_BUSINESS_ACCOUNT_ID}/subscribed_apps`;
      const h = { authorization: `Bearer ${env.WA_TOKEN}` };
      let done = null;
      if (request.method === 'POST') {
        const r = await fetch(base, { method: 'POST', headers: h });
        const jr = await r.json().catch(() => ({}));
        done = r.ok && jr.success ? 'ok' : ((jr.error && (jr.error.error_user_msg || jr.error.message)) || `error ${r.status}`);
      }
      const g = await fetch(base, { headers: h });
      const jg = await g.json().catch(() => ({}));
      if (!g.ok) return json({ error: (jg.error && jg.error.message) || `Meta error ${g.status}`, done });
      const apps = (jg.data || []).map((a) => (a.whatsapp_business_api_data && a.whatsapp_business_api_data.name) || a.name || a.id || 'app');
      return json({ apps, done });
    }
    if (url.pathname === '/api/wa-test' && request.method === 'POST') {
      if (!env.WA_TOKEN) return json({ error: 'Add WA_TOKEN in Cloudflare (Settings → Variables and Secrets) first.' }, 400);
      if (!env.WA_TEMPLATE) return json({ error: 'The WhatsApp template name is not set yet.' }, 400);
      const p = await orderMessageParams(env, url.searchParams.get('n'));
      if (p.error) return json(p, 404);
      return json(await sendOrderMessage(env, url.searchParams.get('to'), p));
    }
    if (url.pathname.startsWith('/api/payments')) return await ownerPayments(request, env, gql, url, json);
    if (url.pathname.startsWith('/api/visitors')) return await ownerVisitors(request, env, gql, url, json);
    if (url.pathname === '/api/abandoned') return await ownerAbandoned(env, gql, url, json);
    if (url.pathname === '/api/wa-settings') {
      if (request.method === 'POST') return json({ settings: await saveWaSettings(env, await request.json()) });
      return json({ settings: await getWaSettings(env) });
    }
    if (url.pathname === '/api/tracklink') {
      const p = await orderMessageParams(env, url.searchParams.get('n'));
      if (p.error) return json(p, 404);
      const t = await gql(env, `query($h: MetaobjectHandleInput!) { metaobjectByHandle(handle: $h) { status: field(key: "status") { value } } }`,
        { h: { type: 'order_tracker', handle: p.handle } });
      const m = t.metaobjectByHandle;
      if (!m) return json({ error: `${p.order} has no tracking page yet (it came before the app was set up).` }, 404);
      return json({ order: p.order, status: m.status && m.status.value, link: env.TRACK_BASE + p.handle });
    }
    if (url.pathname === '/api/postex') return json(await postexInfo(env, url.searchParams.get('cn')));
    if (url.pathname === '/api/vouchers/whatsapp' && request.method === 'POST') {
      if (!env.WA_TOKEN) return json({ error: 'WhatsApp is not connected yet (WA_TOKEN missing).' }, 400);
      const b = await request.json();
      const m = /^data:(image\/(?:jpeg|png));base64,(.+)$/.exec(String(b.image || ''));
      if (!m) return json({ error: 'The voucher picture is missing. Make the voucher again.' }, 400);
      const bytes = Uint8Array.from(atob(m[2]), (c) => c.charCodeAt(0));
      if (bytes.length > 5 * 1024 * 1024) return json({ error: 'The picture is too big for WhatsApp (5 MB).' }, 400);
      const r = await sendImage(env, b.phone, bytes, m[1], b.caption, `Voucher ${String(b.code || '').slice(0, 20)}${b.name ? ' · ' + String(b.name).slice(0, 30) : ''}`);
      return json(r, r.ok ? 200 : 400);
    }
    if (url.pathname !== '/api/vouchers') return json({ error: 'Not found' }, 404);
    if (request.method === 'DELETE') return json(await deleteVoucher(env, gql, url.searchParams.get('code')));
    if (request.method === 'GET') return json({ vouchers: await listVouchers(env, gql) });
    if (request.method === 'POST') {
      const input = checkInput(await request.json());
      if (input.error) return json({ error: input.error }, 400);
      return json(await createVoucher(env, gql, input));
    }
    return json({ error: 'Not allowed' }, 405);
  } catch (err) {
    console.error(err);
    let msg = err.message;
    if (/discount/i.test(msg) && /access denied|scope/i.test(msg)) msg = 'The app needs permission for discounts. Approve the new version of Oscello Helper and open it again.';
    else if (/requiredAccess|access scope/i.test(msg)) {
      const scope = (msg.match(/`(\w+)` access scope/) || [])[1];
      msg = `The app needs one more permission${scope ? ` (${scope})` : ''}. ` + msg.slice(0, 200);
    } else if (/protected customer|not approved/i.test(msg)) msg = 'Shopify has not given this app access to customer names and phone numbers yet (Protected customer data). ' + msg.slice(0, 300);
    return json({ error: msg }, 500);
  }
}

function page(body) {
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Oscello helper</title><style>body{font-family:system-ui,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;color:#24123D}
h1{font-size:22px}p{line-height:1.5}a{color:#4B2580}.ok{display:inline-block;padding:4px 12px;border-radius:20px;background:#E6F6EC;color:#1B7A3A;font-weight:600}</style>
</head><body>${body}</body></html>`, {
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'content-security-policy': 'frame-ancestors https://admin.shopify.com https://*.myshopify.com',
    },
  });
}

async function installed(env, shop) {
  await tokenTable(env);
  return !!(await env.DB.prepare('SELECT shop FROM shop_tokens WHERE shop = ?').bind(shop).first());
}

async function statusPage() {
  return page(`<h1>Oscello helper</h1><p><span class="ok">Installed and working</span></p>
    <p>New orders get their tracking page automatically. When you fulfil an order with a tracking number, the page shows "Dispatched" and the courier link.</p>
    <p>There is nothing to set up here.</p>`);
}

async function finishAuth(url, env) {
  const p = url.searchParams;
  const shop = p.get('shop');
  if (!validShop(shop) || shop !== env.SHOP) return text('Wrong store.', 403);
  if (!(await verifyQuery(p, env.SHOPIFY_CLIENT_SECRET))) return text('Signature check failed.', 401);
  const row = await env.DB.prepare('SELECT state FROM oauth_states WHERE state = ?').bind(p.get('state')).first();
  if (!row) return text('Install link expired. Open /auth again.', 401);
  await env.DB.prepare('DELETE FROM oauth_states WHERE state = ?').bind(p.get('state')).run();

  const res = await fetch(`https://${shop}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET, code: p.get('code'), expiring: 1 }),
  });
  if (!res.ok) return text(`Could not get access from Shopify (${res.status}): ${(await res.text()).slice(0, 300)}`, 502);
  await saveToken(env, shop, await res.json());

  const errors = await registerWebhooks(env, `${url.origin}/webhooks`);
  if (errors.length) return page(`<h1>Installed, but some webhooks failed</h1><pre>${errors.join('\n').replace(/</g, '&lt;')}</pre>`);
  return page(`<h1>Oscello helper installed</h1><p><span class="ok">Done</span></p>
    <p>New orders will now get their tracking page automatically. You can close this tab.</p>
    <p><a href="https://admin.shopify.com/store/${shop.replace('.myshopify.com', '')}/apps">Back to Shopify admin</a></p>`);
}

async function registerWebhooks(env, callbackUrl) {
  const errors = [];
  for (const topic of TOPICS) {
    let d;
    try {
      d = await gql(env, `mutation($t: WebhookSubscriptionTopic!, $u: String!) {
      webhookSubscriptionCreate(topic: $t, webhookSubscription: { uri: $u, format: JSON }) {
        userErrors { message }
      } }`, { t: topic, u: callbackUrl });
    } catch (err) {
      errors.push(`${topic}: ${err.message}`);
      continue;
    }
    const ue = d.webhookSubscriptionCreate.userErrors;
    // "already taken" just means it was registered on an earlier install.
    ue.filter((e) => !/taken/i.test(e.message)).forEach((e) => errors.push(`${topic}: ${e.message}`));
  }
  return errors;
}

// ---------- Shopify Admin API ----------

// Shopify now gives expiring offline tokens (about 1 hour) plus a refresh token.
// The table is created here so no manual database step is needed.
async function tokenTable(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS shop_tokens (
    shop TEXT PRIMARY KEY, token TEXT NOT NULL, refresh_token TEXT,
    expires_at INTEGER, refresh_expires_at INTEGER, updated_at TEXT)`).run();
}

async function saveToken(env, shop, t) {
  await tokenTable(env);
  const now = Date.now();
  await env.DB.prepare(`INSERT OR REPLACE INTO shop_tokens
    (shop, token, refresh_token, expires_at, refresh_expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .bind(shop, t.access_token, t.refresh_token || null,
      t.expires_in ? now + t.expires_in * 1000 : null,
      t.refresh_token_expires_in ? now + t.refresh_token_expires_in * 1000 : null,
      new Date(now).toISOString()).run();
}

async function token(env) {
  await tokenTable(env);
  const row = await env.DB.prepare('SELECT * FROM shop_tokens WHERE shop = ?').bind(env.SHOP).first();
  if (!row) throw new Error('App is not installed yet. Open /auth first.');
  const soon = Date.now() + 5 * 60 * 1000;
  if (!row.expires_at || row.expires_at > soon) return row.token;
  if (!row.refresh_token) throw new Error('Access expired. Open /auth again.');
  const res = await fetch(`https://${env.SHOP}/admin/oauth/access_token`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ client_id: env.SHOPIFY_CLIENT_ID, client_secret: env.SHOPIFY_CLIENT_SECRET,
      grant_type: 'refresh_token', refresh_token: row.refresh_token }),
  });
  if (!res.ok) throw new Error(`Token refresh failed (${res.status}). Open /auth again.`);
  const t = await res.json();
  await saveToken(env, env.SHOP, t);
  return t.access_token;
}

async function gql(env, query, variables = {}) {
  const res = await fetch(`https://${env.SHOP}/admin/api/${env.API_VERSION}/graphql.json`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-Shopify-Access-Token': await token(env) },
    body: JSON.stringify({ query, variables }),
  });
  const raw = await res.text();
  let json;
  try { json = JSON.parse(raw); } catch { throw new Error(`Shopify API ${res.status}: ${raw.slice(0, 300)}`); }
  if (!res.ok || json.errors) throw new Error(`Shopify API ${res.status}: ${JSON.stringify(json.errors || json).slice(0, 500)}`);
  return json.data;
}

async function saveTracker(env, handle, fields) {
  const list = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null)
    .map(([key, value]) => ({ key, value: String(value) }));
  const d = await gql(env, `mutation($h: MetaobjectHandleInput!, $m: MetaobjectUpsertInput!) {
    metaobjectUpsert(handle: $h, metaobject: $m) { metaobject { id } userErrors { field message } } }`,
    { h: { type: 'order_tracker', handle }, m: { fields: list, capabilities: { publishable: { status: 'ACTIVE' } } } });
  const ue = d.metaobjectUpsert.userErrors;
  if (ue.length) throw new Error(`Tracker ${handle}: ${JSON.stringify(ue)}`);
}

async function setOrderLink(env, orderGid, link) {
  const d = await gql(env, `mutation($m: [MetafieldsSetInput!]!) {
    metafieldsSet(metafields: $m) { userErrors { field message } } }`,
    { m: [{ ownerId: orderGid, namespace: 'custom', key: 'tracking_link', type: 'url', value: link }] });
  const ue = d.metafieldsSet.userErrors;
  if (ue.length) throw new Error(`Order link: ${JSON.stringify(ue)}`);
}

// ---------- Webhooks ----------

async function webhook(request, env) {
  const raw = await request.text();
  const ok = await verifyWebhook(raw, request.headers.get('X-Shopify-Hmac-Sha256'), env.SHOPIFY_CLIENT_SECRET);
  if (!ok) return text('Unauthorized', 401);
  const topic = request.headers.get('X-Shopify-Topic');
  const body = JSON.parse(raw || '{}');

  if (topic === 'orders/create') await onOrderCreate(env, body);
  else if (topic === 'fulfillments/create') await onFulfillment(env, body);
  else if (topic === 'orders/cancelled') await onOrderCancelled(env, body);
  // customers/data_request, customers/redact, shop/redact: this app keeps no customer data of its own.
  return text('ok');
}

async function onOrderCreate(env, o) {
  const handle = await trackHandle(o.order_number, orderPhone(o));
  const ship = o.shipping_address || {};
  await saveTracker(env, handle, {
    order_name: o.name,
    first_name: (o.customer && o.customer.first_name) || ship.first_name || '',
    status: startStatus(o),
    city: ship.city || '',
    address: formatAddress(ship),
    items: orderItems(o),
  });
  await setOrderLink(env, o.admin_graphql_api_id, env.TRACK_BASE + handle);
  if (waReady(env) && env.WA_AUTO_SEND === 'on') {
    // Shopify can deliver the same order webhook more than once (retries, or two subscriptions).
    // Send the WhatsApp message only the first time we see this order.
    if (!(await firstSendFor(env, o.name || ('#' + o.order_number)))) return;
    try {
      const p = await orderMessageParams(env, o.order_number);
      if (p.error) throw new Error(p.error);
      await sendOrderMessage(env, orderPhone(o), { ...p, handle });
    } catch (err) {
      console.error('WhatsApp', err.message);
      try { await waLog(env, '#' + o.order_number, orderPhone(o), false, 'Not sent: ' + String(err.message || err).slice(0, 300)); } catch {}
    }
  } else {
    try { await waLog(env, '#' + o.order_number, orderPhone(o), false, 'Not sent: order messages are switched off'); } catch {}
  }
}

async function firstSendFor(env, orderName) {
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wa_sent (order_name TEXT PRIMARY KEY, at TEXT)').run();
    const r = await env.DB.prepare("INSERT OR IGNORE INTO wa_sent (order_name, at) VALUES (?, datetime('now'))").bind(orderName).run();
    return !!(r.meta && r.meta.changes);
  } catch (e) {
    console.error('wa_sent', e.message);
    return true;
  }
}

function money(v) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : String(v || '');
}

// Same message as a new order gets, built from an existing order (for the test button).
async function orderMessageParams(env, n) {
  const num = String(n || '').replace(/\D/g, '');
  if (!num) return { error: 'Write an order number.' };
  const d = await gql(env, `query($q: String!) { orders(first: 1, query: $q) { nodes { name phone
      totalPriceSet { shopMoney { amount } }
      customer { firstName } shippingAddress { firstName phone address1 address2 city province }
      billingAddress { phone } lineItems(first: 20) { nodes { title variantTitle quantity } } } }
      }`, { q: `name:#${num}` });
  const o = d.orders.nodes[0];
  if (!o) return { error: `Order #${num} not found.` };
  const ship = o.shippingAddress || {};
  const phone = o.phone || ship.phone || (o.billingAddress && o.billingAddress.phone) || '';
  const items = o.lineItems.nodes.map((li) => `${li.title}${li.variantTitle && li.variantTitle !== 'Default Title' ? ` (${li.variantTitle})` : ''} × ${li.quantity}`).join(', ');
  return {
    firstName: (o.customer && o.customer.firstName) || ship.firstName || '',
    order: o.name, items, total: money(o.totalPriceSet.shopMoney.amount),
    address: formatAddress({ address1: ship.address1, address2: ship.address2, city: ship.city, province: ship.province }),
    handle: await trackHandle(o.name, phone),
    image: (await orderImage(env, num)) || env.WA_FALLBACK_IMAGE || '',
  };
}

// Product photo is optional: if the app may not read it, the message goes without a photo.
async function orderImage(env, num) {
  try {
    const d = await gql(env, `query($q: String!) { orders(first: 1, query: $q) { nodes { lineItems(first: 5) { nodes { image { url } } } } } }`, { q: `name:#${num}` });
    const o = d.orders.nodes[0];
    return o ? firstImage(o.lineItems.nodes) : '';
  } catch (err) {
    console.error('order photo', err.message.slice(0, 200));
    return '';
  }
}

// The first product photo in the order (variant photo first), as a JPG that WhatsApp accepts.
function firstImage(items) {
  for (const li of items) {
    const url = li.image && li.image.url;
    if (url) return url;
  }
  return '';
}



async function orderForHandle(env, orderId) {
  const d = await gql(env, `query($id: ID!) { order(id: $id) {
    name phone
    shippingAddress { phone } billingAddress { phone }
    customer { defaultPhoneNumber { phoneNumber } } } }`,
    { id: `gid://shopify/Order/${orderId}` });
  const o = d.order;
  const phone = o.phone || (o.shippingAddress && o.shippingAddress.phone) || (o.billingAddress && o.billingAddress.phone) ||
    (o.customer && o.customer.defaultPhoneNumber && o.customer.defaultPhoneNumber.phoneNumber) || '';
  return { name: o.name, handle: await trackHandle(o.name, phone) };
}

// From the thank-you page block: /track/go?o=<order id>&t=<checkout token>.
// The checkout token is only known to the buyer, so it proves the order is theirs.
// The order can take a few seconds to exist after checkout, so we wait and retry.
async function goToTracker(url, env) {
  const findPage = 'https://oscello.com/pages/track-order';
  const o = (url.searchParams.get('o') || '').replace(/\D/g, '');
  const t = (url.searchParams.get('t') || '').replace(/[^A-Za-z0-9_-]/g, '');
  const n = Math.min(parseInt(url.searchParams.get('n') || '0', 10) || 0, 20);
  if (!o || !t) return Response.redirect(findPage, 302);
  const d = await gql(env, `query($id: ID!) { order(id: $id) { checkoutToken } }`, { id: `gid://shopify/Order/${o}` });
  if (!d.order) {
    if (n >= 15) return Response.redirect(findPage, 302);
    const next = `/track/go?o=${o}&t=${encodeURIComponent(t)}&n=${n + 1}`;
    return new Response(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="refresh" content="2;url=${next}"><title>Oscello</title>
<body style="margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;background:#F5EBFE;color:#24123D;text-align:center;padding:24px">
<div><p style="font-size:18px;margin:0 0 8px">Getting your tracking page ready…</p><p style="opacity:.7;margin:0">This takes a few seconds.</p></div></body>`,
      { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
  }
  if (d.order.checkoutToken !== t) return Response.redirect(findPage, 302);
  const { handle } = await orderForHandle(env, o);
  return Response.redirect(`https://oscello.com/pages/track/${handle}`, 302);
}

async function onFulfillment(env, f) {
  const { handle } = await orderForHandle(env, f.order_id);
  const number = f.tracking_number || (f.tracking_numbers || [])[0] || '';
  const company = f.tracking_company || '';
  await saveTracker(env, handle, {
    status: 'Dispatched',
    courier: company,
    courier_tracking: number,
    courier_url: courierUrl(company, number, f.tracking_url || (f.tracking_urls || [])[0]) || undefined,
  });
}

async function onOrderCancelled(env, o) {
  const handle = await trackHandle(o.order_number, orderPhone(o));
  await saveTracker(env, handle, { status: 'Cancelled' });
}

// ---------- Courier refresh (cron) ----------

async function refreshCouriers(env) {
  if (!env.POSTEX_TOKEN) return;
  const d = await gql(env, `{ metaobjects(type: "order_tracker", first: 100, sortKey: "updated_at", reverse: true) {
    nodes { handle status: field(key: "status") { value } courier: field(key: "courier") { value }
            cn: field(key: "courier_tracking") { value } } } }`);
  for (const m of d.metaobjects.nodes) {
    const status = m.status && m.status.value;
    const courier = (m.courier && m.courier.value) || '';
    const cn = m.cn && m.cn.value;
    if (status !== 'Dispatched' || !cn || !/postex/i.test(courier)) continue;
    try {
      if (await postexDelivered(env, cn)) await saveTracker(env, m.handle, { status: 'Delivered' });
    } catch (err) {
      console.error(`PostEx ${cn}:`, err.message);
    }
  }
}

async function postexInfo(env, cn) {
  if (!env.POSTEX_TOKEN) throw new Error('PostEx token is not added in Cloudflare yet.');
  cn = String(cn || '').trim();
  if (!cn) throw new Error('Write a tracking number.');
  const res = await fetch(env.POSTEX_TRACK_URL.replace('{cn}', encodeURIComponent(cn)), { headers: { token: env.POSTEX_TOKEN } });
  const raw = await res.text();
  let j; try { j = JSON.parse(raw); } catch { throw new Error(`PostEx ${res.status}: ${raw.slice(0, 200)}`); }
  if (!res.ok) throw new Error(`PostEx ${res.status}: ${j.statusMessage || raw.slice(0, 200)}`);
  const dist = j.dist || {};
  const history = (dist.transactionStatusHistory || []).map((h) => `${h.transactionStatusMessageCode || ''} ${h.transactionStatusMessage || ''}`.trim());
  return { status: dist.transactionStatus || j.statusMessage || '', delivered: history.some((h) => h.startsWith('0005')) || String(dist.transactionStatus || '').toLowerCase() === 'delivered', history };
}

// Reads PostEx's tracking reply and looks for a delivered status.
// Fields from the PostEx Merchant API guide v4.1.9: dist.transactionStatus and dist.transactionStatusHistory.
async function postexDelivered(env, cn) {
  const res = await fetch(env.POSTEX_TRACK_URL.replace('{cn}', encodeURIComponent(cn)), { headers: { token: env.POSTEX_TOKEN } });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const j = await res.json();
  const dist = j.dist || {};
  // History code 0005 = Delivered (PostEx Merchant API guide v4.1.9).
  const history = dist.transactionStatusHistory || [];
  if (history.some((h) => h.transactionStatusMessageCode === '0005')) return true;
  const status = String(dist.transactionStatus || '').toLowerCase();
  return status === 'delivered';
}
