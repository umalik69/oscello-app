// Sends the order message on WhatsApp (Meta WhatsApp Cloud API) with the customer's own tracking link.
// Needs: WA_PHONE_NUMBER_ID and WA_TEMPLATE (wrangler.toml), WA_TOKEN (Cloudflare secret).
// The template is made and approved in WhatsApp Manager; its button is a dynamic link
// https://oscello.com/pages/track/{{1}}, and {{1}} gets the order's tracking code.
import { waPhone } from './lib.js';

export function waReady(env) {
  return !!(env.WA_TOKEN && env.WA_PHONE_NUMBER_ID && env.WA_TEMPLATE);
}

// Header: product photo. Body: {{1}} first name, {{2}} order number, {{3}} items, {{4}} total, {{5}} address.
export function templateMessage(env, to, p) {
  // bold = WhatsApp's *text*; stars inside the value are removed so the bold can't break.
  const text = (v, max = 150, bold = false) => {
    let t = String(v || '-').replace(/\s*\n\s*/g, ', ').replace(/\s{2,}/g, ' ').trim();
    if (bold) t = t.replace(/[*_~]/g, '');
    if (t.length > max) t = t.slice(0, max - 1).trimEnd() + '…';
    t = t || '-';
    return { type: 'text', text: bold ? `*${t}*` : t };
  };
  const components = [];
  if (env.WA_HEADER_IMAGE !== 'off' && p.image) components.push({ type: 'header', parameters: [{ type: 'image', image: { link: p.image } }] });
  components.push(
    { type: 'body', parameters: [text(p.firstName || 'there', 40, true), text(p.order, 20, true), text(p.items, 120, true), text(p.total, 20, true), text(p.address, 150)] },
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

async function log(env, order, to, ok, info) {
  try {
    await env.DB.prepare('CREATE TABLE IF NOT EXISTS wa_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, order_name TEXT, phone TEXT, ok INTEGER, info TEXT, sent_at TEXT)').run();
    await env.DB.prepare("INSERT INTO wa_messages (order_name, phone, ok, info, sent_at) VALUES (?, ?, ?, ?, datetime('now'))")
      .bind(order, to.slice(0, 4) + '•••' + to.slice(-3), ok ? 1 : 0, String(info).slice(0, 300)).run();
  } catch (e) { console.error('wa log', e.message); }
}

export async function sendOrderMessage(env, phone, p) {
  const to = waPhone(phone);
  if (!to) { await log(env, p.order, '', false, 'No valid Pakistani mobile number on the order'); return { ok: false, error: 'No valid mobile number' }; }
  const res = await fetch(`https://graph.facebook.com/${env.WA_API_VERSION || 'v23.0'}/${env.WA_PHONE_NUMBER_ID}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${env.WA_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify(templateMessage(env, to, p)),
  });
  const j = await res.json().catch(() => ({}));
  const ok = res.ok && j.messages && j.messages[0];
  const info = ok ? `sent ${j.messages[0].id}` : `error ${res.status}: ${(j.error && (j.error.error_user_msg || j.error.message)) || 'unknown'}`;
  await log(env, p.order, to, ok, info);
  return ok ? { ok: true } : { ok: false, error: info };
}

export async function lastMessages(env) {
  try {
    const r = await env.DB.prepare('SELECT order_name, phone, ok, info, sent_at FROM wa_messages ORDER BY id DESC LIMIT 5').all();
    return r.results || [];
  } catch { return []; }
}
