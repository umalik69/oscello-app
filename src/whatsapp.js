// Sends the order message on WhatsApp (Meta WhatsApp Cloud API) with the customer's own tracking link.
// Needs: WA_PHONE_NUMBER_ID and WA_TEMPLATE (wrangler.toml), WA_TOKEN (Cloudflare secret).
// The template is made and approved in WhatsApp Manager; its button is a dynamic link
// https://oscello.com/pages/track/{{1}}, and {{1}} gets the order's tracking code.
import { waPhone } from './lib.js';

export function waReady(env) {
  return !!(env.WA_TOKEN && env.WA_PHONE_NUMBER_ID && env.WA_TEMPLATE);
}

// Message style the owner can change in Oscello Helper → WhatsApp → Message style.
export const WA_DEFAULTS = {
  frame: true,            // true = whole photo inside a coloured frame; false = WhatsApp crops it
  frameColor: 'EFE3FC',   // frame colour (hex, no #)
  bold: { name: true, order: true, items: true, total: true, address: false },
};

export function cleanWaSettings(x) {
  x = x || {};
  const hex = String(x.frameColor || WA_DEFAULTS.frameColor).replace(/^#/, '').toUpperCase();
  const b = x.bold || {};
  const pick = (k) => (typeof b[k] === 'boolean' ? b[k] : WA_DEFAULTS.bold[k]);
  return {
    frame: typeof x.frame === 'boolean' ? x.frame : WA_DEFAULTS.frame,
    frameColor: /^[0-9A-F]{6}$/.test(hex) ? hex : WA_DEFAULTS.frameColor,
    bold: { name: pick('name'), order: pick('order'), items: pick('items'), total: pick('total'), address: pick('address') },
  };
}

async function settingsTable(env) {
  await env.DB.prepare('CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)').run();
}

export async function getWaSettings(env) {
  try {
    await settingsTable(env);
    const row = await env.DB.prepare("SELECT value FROM app_settings WHERE key = 'wa_style'").bind().first();
    return cleanWaSettings(row ? JSON.parse(row.value) : {});
  } catch { return cleanWaSettings({}); }
}

export async function saveWaSettings(env, input) {
  const v = cleanWaSettings(input);
  await settingsTable(env);
  await env.DB.prepare("INSERT INTO app_settings (key, value) VALUES ('wa_style', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(JSON.stringify(v)).run();
  return v;
}

// Shopify's CDN can fit the photo, uncut, inside a wide 1.91:1 frame (the shape WhatsApp shows
// template photos in) and turn it into a JPG (WhatsApp takes no WebP).
export function photoUrl(raw, st) {
  if (!raw) return '';
  try {
    const u = new URL(raw);
    ['width', 'height', 'pad_color', 'format', 'crop'].forEach((k) => u.searchParams.delete(k));
    if (st && st.frame) {
      u.searchParams.set('width', '1146');
      u.searchParams.set('height', '600');
      u.searchParams.set('pad_color', st.frameColor);
    } else {
      u.searchParams.set('width', '1000');
    }
    u.searchParams.set('format', 'pjpg');
    return u.toString();
  } catch { return raw; }
}

// Header: product photo. Body: {{1}} first name, {{2}} order number, {{3}} items, {{4}} total, {{5}} address.
export function templateMessage(env, to, p, st) {
  st = st || cleanWaSettings({});
  // bold = WhatsApp's *text*; stars inside the value are removed so the bold can't break.
  const text = (v, max = 150, bold = false) => {
    let t = String(v || '-').replace(/\s*\n\s*/g, ', ').replace(/\s{2,}/g, ' ').trim();
    if (bold) t = t.replace(/[*_~]/g, '');
    if (t.length > max) t = t.slice(0, max - 1).trimEnd() + '…';
    t = t || '-';
    return { type: 'text', text: bold ? `*${t}*` : t };
  };
  const components = [];
  const img = p.image ? photoUrl(p.image, st) : '';
  if (env.WA_HEADER_IMAGE !== 'off' && img) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: img } }] });
  const B = st.bold;
  components.push(
    { type: 'body', parameters: [text(p.firstName || 'there', 40, B.name), text(p.order, 20, B.order), text(p.items, 120, B.items), text(p.total, 20, B.total), text(p.address, 150, B.address)] },
    { type: 'button', sub_type: 'url', index: '0', parameters: [{ type: 'text', text: p.handle }] },
  );
  return {
    messaging_product: 'whatsapp',
    to,
    type: 'template',
    template: {
      name: env.WA_TEMPLATE,
      language: { code: env.WA_TEMPLATE_LANG || 'en' },
      components,
    },
  };
}

export async function log(env, order, to, ok, info, wamid) {
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wa_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, order_name TEXT, phone TEXT, ok INTEGER, info TEXT, sent_at TEXT)').run();
    await addStatusColumns(env);
    await env.DB.prepare("INSERT INTO wa_messages (order_name, phone, ok, info, sent_at, wamid) VALUES (?, ?, ?, ?, datetime('now'), ?)")
      .bind(order, to, ok ? 1 : 0, String(info).slice(0, 300), wamid || null).run();
  } catch (e) { console.error('wa log', e.message); }
}

async function addStatusColumns(env) {
  for (const col of ['wamid TEXT', 'status TEXT']) {
    try { await env.DB.prepare(`ALTER TABLE wa_messages ADD COLUMN ${col}`).run(); } catch {}
  }
}

// Meta's delivery reports. Meta first says "accepted" (that is our "Order message sent"),
// then later sends sent / delivered / read, or failed with the reason. Without these we cannot see a dropped message.
// Needs WA_VERIFY_TOKEN and WA_APP_SECRET (Cloudflare secrets) and this URL set as the webhook in the Meta app.
const RANK = { sent: 1, delivered: 2, read: 3 };
export async function waStatusWebhook(request, env, url) {
  if (request.method === 'GET') {
    const p = url.searchParams;
    if (env.WA_VERIFY_TOKEN && p.get('hub.mode') === 'subscribe' && p.get('hub.verify_token') === env.WA_VERIFY_TOKEN) {
      await hookSeen(env, 'Meta verified the webhook');
      return new Response(p.get('hub.challenge') || '', { status: 200 });
    }
    if (p.get('hub.mode')) await hookSeen(env, env.WA_VERIFY_TOKEN ? 'Verify refused: token does not match WA_VERIFY_TOKEN' : 'Verify refused: WA_VERIFY_TOKEN is not set in Cloudflare');
    return new Response('Forbidden', { status: 403 });
  }
  if (request.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const raw = await request.text();
  if (!env.WA_APP_SECRET) { await hookSeen(env, 'Refused: WA_APP_SECRET is not set in Cloudflare'); return new Response('No secret', { status: 401 }); }
  if (!(await metaSignatureOk(raw, request.headers.get('x-hub-signature-256'), env.WA_APP_SECRET))) {
    await hookSeen(env, 'Refused: signature did not match. WA_APP_SECRET must be the App secret of the same Meta app');
    return new Response('Bad signature', { status: 401 });
  }
  let body; try { body = JSON.parse(raw); } catch { return new Response('ok'); }
  const n = (body.entry || []).reduce((a, e) => a + (e.changes || []).reduce((b, c) => b + ((c.value && c.value.statuses) || []).length, 0), 0);
  await hookSeen(env, n ? `Received ${n} delivery report(s)` : 'Received (no delivery report in it)');
  await addStatusColumns(env);
  for (const entry of body.entry || []) {
    for (const ch of entry.changes || []) {
      for (const st of (ch.value && ch.value.statuses) || []) {
        if (!st.id || !st.status) continue;
        const row = await env.DB.prepare('SELECT id, status FROM wa_messages WHERE wamid = ?').bind(st.id).first();
        if (!row) continue;
        if (st.status === 'failed') {
          const e = (st.errors || [])[0] || {};
          const why = [e.code, e.title, e.error_data && e.error_data.details].filter(Boolean).join(' · ');
          await env.DB.prepare('UPDATE wa_messages SET ok = 0, status = ?, info = ? WHERE id = ?')
            .bind('failed', ('Not delivered: ' + (why || 'Meta gave no reason')).slice(0, 300), row.id).run();
          await raiseAlert(env, e.code, e.title);
        } else if (RANK[st.status] && row.status !== 'failed' && RANK[st.status] > (RANK[row.status] || 0)) {
          const label = { sent: 'Sent, not delivered yet', delivered: 'Delivered', read: 'Delivered and read' }[st.status];
          await env.DB.prepare('UPDATE wa_messages SET status = ?, info = ? WHERE id = ?').bind(st.status, label, row.id).run();
          if (st.status !== 'sent') await clearAlert(env);
        }
      }
    }
  }
  return new Response('ok');
}

// Problems with the WhatsApp account itself (not with one customer's number). Shown as a red banner in the Helper
// until a later message is delivered again.
const ACCOUNT_CODES = {
  131042: 'Meta billing problem: a WhatsApp bill is unpaid or the card was declined. Pay it in business.facebook.com → Billing & payments (WhatsApp).',
  131031: 'The WhatsApp business account is locked by Meta. Check WhatsApp Manager for the reason.',
  131048: 'Meta is limiting our messages because too many were reported or blocked.',
  368: 'Meta has temporarily restricted the WhatsApp account. Check WhatsApp Manager.',
  131045: 'The WhatsApp number is not registered properly. Check the phone number in WhatsApp Manager.',
};
export async function raiseAlert(env, code, detail) {
  const why = ACCOUNT_CODES[Number(code)];
  if (!why) return;
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wa_alert (id INTEGER PRIMARY KEY, code INTEGER, info TEXT, at TEXT)').run();
    await env.DB.prepare("INSERT OR REPLACE INTO wa_alert (id, code, info, at) VALUES (1, ?, ?, datetime('now'))")
      .bind(Number(code), (why + (detail ? ` (Meta: ${detail})` : '')).slice(0, 300)).run();
  } catch (e) { console.error('wa alert', e.message); }
}
async function clearAlert(env) {
  try { await env.DB.prepare('DELETE FROM wa_alert').run(); } catch {}
}
export async function currentAlert(env) {
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wa_alert (id INTEGER PRIMARY KEY, code INTEGER, info TEXT, at TEXT)').run();
    return (await env.DB.prepare('SELECT code, info, at FROM wa_alert WHERE id = 1').first()) || null;
  } catch { return null; }
}

async function hookSeen(env, what) {
  try {
    if (!env.DB) return;
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wa_hooks (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, what TEXT)').run();
    await env.DB.prepare("INSERT INTO wa_hooks (at, what) VALUES (datetime('now'), ?)").bind(String(what).slice(0, 200)).run();
    await env.DB.prepare('DELETE FROM wa_hooks WHERE id NOT IN (SELECT id FROM wa_hooks ORDER BY id DESC LIMIT 20)').run();
  } catch (e) { console.error('wa hooks', e.message); }
}

export async function lastHooks(env) {
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wa_hooks (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT, what TEXT)').run();
    const r = await env.DB.prepare('SELECT at, what FROM wa_hooks ORDER BY id DESC LIMIT 3').all();
    return r.results || [];
  } catch { return []; }
}

export async function metaSignatureOk(raw, header, secret) {
  if (!header || !header.startsWith('sha256=')) return false;
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  const hex = [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
  const got = header.slice(7).toLowerCase();
  if (got.length !== hex.length) return false;
  let diff = 0; for (let i = 0; i < hex.length; i++) diff |= hex.charCodeAt(i) ^ got.charCodeAt(i);
  return diff === 0;
}

export async function sendOrderMessage(env, phone, p) {
  const to = waPhone(phone);
  if (!to) { await log(env, p.order, '', false, 'No valid Pakistani mobile number on the order'); return { ok: false, error: 'No valid mobile number' }; }
  const res = await fetch(`https://graph.facebook.com/${env.WA_API_VERSION || 'v23.0'}/${env.WA_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.WA_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(templateMessage(env, to, p, await getWaSettings(env))),
  });
  const j = await res.json().catch(() => ({}));
  const ok = res.ok && j.messages && j.messages[0];
  const info = ok ? 'Order message sent' : `error ${res.status}: ${(j.error && (j.error.error_user_msg || j.error.message)) || 'unknown'}`;
  if (!ok && j.error) await raiseAlert(env, j.error.code, j.error.message);
  await log(env, `${p.order}${p.firstName ? ' · ' + p.firstName : ''}`, to, ok, info, ok ? j.messages[0].id : null);
  return ok ? { ok: true } : { ok: false, error: info };
}

export async function lastMessages(env) {
  try {
    await addStatusColumns(env);
    const r = await env.DB.prepare('SELECT order_name, phone, ok, info, sent_at, status FROM wa_messages ORDER BY id DESC LIMIT 20').all();
    return r.results || [];
  } catch { return []; }
}

// Sends a picture with a caption (the voucher image) through the official WhatsApp API.
// WhatsApp allows a free-form message like this only within 24 hours of the customer's last
// message to us; outside that window Meta refuses it (error 131047).
export async function sendImage(env, phone, bytes, mime, caption, label) {
  label = String(label || 'Voucher').slice(0, 60);
  const to = waPhone(phone);
  if (!to) { await log(env, label, String(phone || ''), false, 'Not a valid Pakistani mobile number'); return { ok: false, error: 'Write a valid Pakistani mobile number (03xx…).' }; }
  const base = `https://graph.facebook.com/${env.WA_API_VERSION || 'v23.0'}/${env.WA_PHONE_NUMBER_ID}`;
  const auth = { authorization: `Bearer ${env.WA_TOKEN}` };
  const form = new FormData();
  form.append('messaging_product', 'whatsapp');
  form.append('type', mime);
  form.append('file', new Blob([bytes], { type: mime }), mime === 'image/png' ? 'voucher.png' : 'voucher.jpg');
  const up = await fetch(`${base}/media`, { method: 'POST', headers: auth, body: form });
  const uj = await up.json().catch(() => ({}));
  if (!up.ok || !uj.id) {
    const e = `Picture upload failed: ${(uj.error && uj.error.message) || up.status}`;
    await log(env, label, to, false, e);
    return { ok: false, error: e };
  }
  const res = await fetch(`${base}/messages`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', to, type: 'image', image: { id: uj.id, caption: String(caption || '').slice(0, 1024) } }),
  });
  const j = await res.json().catch(() => ({}));
  if (res.ok && j.messages && j.messages[0]) { await log(env, label, to, true, 'Voucher picture sent'); return { ok: true }; }
  const code = j.error && j.error.code;
  const info = (j.error && (j.error.error_data && j.error.error_data.details || j.error.message)) || `HTTP ${res.status}`;
  await log(env, label, to, false, code === 131047 ? 'Not sent: customer has not messaged in the last 24 hours' : `error ${code || res.status}: ${info}`);
  if (code === 131047) return { ok: false, window: true, error: 'WhatsApp only lets a business send a picture to a customer who messaged in the last 24 hours. This customer has not, so use Download image and send it from your phone, or ask them to message you first.' };
  return { ok: false, error: `WhatsApp: ${info}` };
}
