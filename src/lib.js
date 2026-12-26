// Small helpers shared by the worker and the tests. No network calls here.

// Same rule as the theme's track form: digits only, drop 0092 / 92 / 0 prefixes, keep the last 10 digits.
export function normPhone(p) {
  let d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('0092')) d = d.slice(4);
  if (d.startsWith('92') && d.length === 12) d = d.slice(2);
  if (d.startsWith('0')) d = d.slice(1);
  return d.slice(-10);
}

export async function sha256Hex(text) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Tracking page handle, e.g. osc-8475-5a1f2d6a. Must match the theme's track form.
export async function trackHandle(orderNumber, phone) {
  const n = String(orderNumber).replace(/\D/g, '');
  const h = (await sha256Hex('oscello|' + normPhone(phone))).slice(0, 8);
  return `osc-${n}-${h}`;
}

export function orderPhone(o) {
  return (
    o.phone ||
    (o.shipping_address && o.shipping_address.phone) ||
    (o.billing_address && o.billing_address.phone) ||
    (o.customer && o.customer.phone) ||
    ''
  );
}

export function orderItems(o) {
  return (o.line_items || [])
    .map((li) => {
      const v = li.variant_title && li.variant_title !== 'Default Title' ? ` (${li.variant_title})` : '';
      return `${li.title}${v} × ${li.quantity}`;
    })
    .join('\n');
}

// Cash on delivery orders wait for the Rs 100 confirmation; paid orders are confirmed straight away.
export function startStatus(o) {
  return o.financial_status === 'paid' ? 'Confirmed' : 'Confirmation pending';
}

export function courierUrl(company, number, fallbackUrl) {
  const c = String(company || '').toLowerCase();
  if (c.includes('postex') && number) return `https://postex.pk/tracking?cn=${encodeURIComponent(number)}`;
  if (fallbackUrl) return fallbackUrl;
  if (c.includes('dex') || c.includes('daraz')) return 'https://dex.com.pk/tracking';
  return '';
}

function b64(buf) {
  let s = '';
  for (const b of new Uint8Array(buf)) s += String.fromCharCode(b);
  return btoa(s);
}

async function hmacKey(secret) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}

function safeEqual(a, b) {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

// Webhook check: base64 HMAC of the raw body.
export async function verifyWebhook(rawBody, headerHmac, secret) {
  if (!headerHmac) return false;
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(rawBody));
  return safeEqual(b64(sig), headerHmac);
}

// OAuth callback check: hex HMAC of the sorted query string without "hmac".
export async function verifyQuery(params, secret) {
  const hmac = params.get('hmac');
  if (!hmac) return false;
  const msg = [...params.entries()]
    .filter(([k]) => k !== 'hmac' && k !== 'signature')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(msg));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return safeEqual(hex, hmac);
}

export function validShop(shop) {
  return /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/.test(String(shop || ''));
}

// Short-lived pass for the voucher page inside Shopify admin (12 hours).
async function hexHmac(secret, msg) {
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(secret), new TextEncoder().encode(msg));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function makeSession(secret, shop, now = Date.now()) {
  const exp = now + 12 * 3600 * 1000;
  return `${exp}.${await hexHmac(secret, `${shop}|${exp}`)}`;
}

export async function checkSession(secret, shop, token, now = Date.now()) {
  const [exp, sig] = String(token || '').split('.');
  if (!exp || !sig || Number(exp) < now) return false;
  return safeEqual(sig, await hexHmac(secret, `${shop}|${exp}`));
}

// One address as the tracking page shows it: one part per line.
export function formatAddress(a) {
  if (!a) return '';
  const parts = [a.address1, a.address2, [a.city, a.province].filter(Boolean).join(', ')]
    .map((p) => String(p || '').trim()).filter(Boolean);
  return parts.join('\n');
}

const OPEN_EDIT = ['', 'received', 'order placed', 'confirmation pending', 'confirmed'];
// The customer can change the address only until the parcel is packed.
export function canEditAddress(status) {
  return OPEN_EDIT.includes(String(status || '').trim().toLowerCase());
}

// Pakistani number in the form WhatsApp wants: 923001234567.
export function waPhone(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  let n = d;
  if (n.startsWith('0092')) n = n.slice(4);
  else if (n.startsWith('92') && n.length === 12) n = n.slice(2);
  else if (n.startsWith('0')) n = n.slice(1);
  n = n.slice(-10);
  return /^3\d{9}$/.test(n) ? `92${n}` : '';
}

function clean(v, max) {
  return String(v == null ? '' : v).replace(/[\u0000-\u001f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
}

// Checks what the customer typed on the tracking page.
export function checkAddressInput(b) {
  b = b || {};
  const handle = String(b.handle || '');
  if (!/^osc-\d{1,10}-[0-9a-f]{8}$/.test(handle)) return { error: 'This tracking link is not valid.' };
  const house = clean(b.house, 120);
  const area = clean(b.area, 120);
  const landmark = clean(b.landmark, 100);
  const city = clean(b.city, 60);
  const phone2 = clean(b.phone2, 20).replace(/[^\d+ -]/g, '');
  if (house.length < 3) return { error: 'Write your house number and street.' };
  if (area.length < 3) return { error: 'Write your area and road.' };
  if (city.length < 2) return { error: 'Write your city.' };
  return { handle, house, area, landmark, city, phone2 };
}

// address2 carries the area, the landmark and the extra phone, so the courier sees all of it.
export function addressLines(i) {
  const address2 = [i.area, i.landmark && `Near ${i.landmark}`, i.phone2 && `Extra phone ${i.phone2}`].filter(Boolean).join(', ');
  return { address1: i.house, address2, city: i.city };
}
