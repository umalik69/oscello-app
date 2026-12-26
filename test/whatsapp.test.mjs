import test from 'node:test';
import assert from 'node:assert/strict';
import { waPhone } from '../src/lib.js';
import { templateMessage, sendOrderMessage, waReady } from '../src/whatsapp.js';

test('phone numbers become WhatsApp numbers', () => {
  assert.equal(waPhone('0300-1234567'), '923001234567');
  assert.equal(waPhone('+92 312 6943683'), '923126943683');
  assert.equal(waPhone('0092 3001234567'), '923001234567');
  assert.equal(waPhone('042 1234567'), '');
});

test('template carries the tracking code in the button', () => {
  const m = templateMessage({ WA_TEMPLATE: 'order_tracking_link' }, '923001234567',
    { firstName: 'Mushtaq', order: '#8479', items: 'Gloves (Grey) × 1', total: '1,299', address: 'Leopard office\nBuner', handle: 'osc-8479-35e37210' });
  assert.equal(m.template.name, 'order_tracking_link');
  assert.equal(m.template.components[0].parameters[4].text, 'Leopard office, Buner');
  assert.equal(m.template.components[1].parameters[0].text, 'osc-8479-35e37210');
});

test('sends through the Cloud API and logs the result', async () => {
  const sent = [];
  globalThis.fetch = async (url, init) => { sent.push({ url, init }); return new Response(JSON.stringify({ messages: [{ id: 'wamid.1' }] })); };
  const db = { prepare: () => ({ run: async () => ({}), bind: () => ({ run: async () => ({}) }) }) };
  const env = { WA_TOKEN: 't', WA_PHONE_NUMBER_ID: '1438594076005429', WA_TEMPLATE: 'order_tracking_link', DB: db };
  assert.ok(waReady(env));
  const r = await sendOrderMessage(env, '03001234567', { order: '#1', handle: 'osc-1-aaaaaaaa' });
  assert.ok(r.ok);
  assert.match(sent[0].url, /graph\.facebook\.com\/v23\.0\/1438594076005429\/messages/);
  assert.equal(sent[0].init.headers.authorization, 'Bearer t');
  assert.ok(!waReady({ ...env, WA_TEMPLATE: '' }));
});

test('product photo goes in the header and long text is cut', () => {
  const m = templateMessage({ WA_TEMPLATE: 't' }, '923001234567',
    { firstName: 'A', order: '#1', items: 'x'.repeat(300), total: '1', address: 'y', handle: 'osc-1-aaaaaaaa', image: 'https://cdn.shopify.com/a.jpg?format=pjpg' });
  assert.equal(m.template.components[0].type, 'header');
  assert.equal(m.template.components[0].parameters[0].image.link, 'https://cdn.shopify.com/a.jpg?width=1146&height=600&pad_color=EFE3FC&format=pjpg');
  assert.equal(m.template.components[1].parameters[2].text.length, 122);
  assert.equal(m.template.components[1].parameters[0].text, '*A*');
  const n = templateMessage({ WA_TEMPLATE: 't' }, '9230', { order: '#1', handle: 'h' });
  assert.equal(n.template.components[0].type, 'body');
});

test('message style: frame colour, no frame, and bold switches', async () => {
  const { cleanWaSettings, photoUrl } = await import('../src/whatsapp.js');
  const st = cleanWaSettings({ frame: true, frameColor: '#ffffff', bold: { name: false, address: true } });
  assert.equal(st.frameColor, 'FFFFFF');
  assert.equal(photoUrl('https://cdn.shopify.com/a.jpg?v=1', st), 'https://cdn.shopify.com/a.jpg?v=1&width=1146&height=600&pad_color=FFFFFF&format=pjpg');
  assert.equal(photoUrl('https://cdn.shopify.com/a.jpg', cleanWaSettings({ frame: false })), 'https://cdn.shopify.com/a.jpg?width=1000&format=pjpg');
  assert.equal(cleanWaSettings({ frameColor: 'zzz' }).frameColor, 'EFE3FC');
  const m = templateMessage({ WA_TEMPLATE: 't' }, '92', { firstName: 'Ali', order: '#1', items: 'x', total: '5', address: 'Lahore', handle: 'h' }, st);
  const ps = m.template.components[0].parameters;
  assert.equal(ps[0].text, 'Ali');
  assert.equal(ps[4].text, '*Lahore*');
});

test('voucher picture is uploaded, then sent with its caption', async () => {
  const { sendImage } = await import('../src/whatsapp.js');
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/media')) return new Response(JSON.stringify({ id: 'MEDIA1' }));
    return new Response(JSON.stringify({ messages: [{ id: 'wamid.2' }] }));
  };
  const db = { prepare: () => ({ run: async () => ({}), bind: () => ({ run: async () => ({}) }) }) };
  const env = { WA_TOKEN: 't', WA_PHONE_NUMBER_ID: '1438594076005429', DB: db };
  const r = await sendImage(env, '0300 1234567', new Uint8Array([1, 2, 3]), 'image/jpeg', 'Your voucher OSC-AB12');
  assert.ok(r.ok);
  const msg = JSON.parse(calls[1].init.body);
  assert.equal(msg.type, 'image');
  assert.equal(msg.image.id, 'MEDIA1');
  assert.equal(msg.to, '923001234567');
  globalThis.fetch = async (url) => url.endsWith('/media') ? new Response(JSON.stringify({ id: 'M' })) : new Response(JSON.stringify({ error: { code: 131047, message: 'Re-engagement message' } }), { status: 400 });
  const r2 = await sendImage(env, '03001234567', new Uint8Array([1]), 'image/jpeg', 'x');
  assert.ok(r2.window && /24 hours/.test(r2.error));
});
