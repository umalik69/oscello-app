import test from 'node:test';
import assert from 'node:assert/strict';
import { normPhone, trackHandle, verifyWebhook, verifyQuery, startStatus, courierUrl, orderItems } from '../src/lib.js';

test('phone in any format gives the same digits', () => {
  for (const p of ['03126943683', '+92 312 6943683', '0092-312-6943683', '92 3126943683', '312-694-3683']) {
    assert.equal(normPhone(p), '3126943683');
  }
});

test('handle matches the real order #8475 page and the demo page', async () => {
  assert.equal(await trackHandle('#8475', '+92 312 6943683'), 'osc-8475-5a1f2d6a');
  assert.equal(await trackHandle(0, '0300 1234567'), 'osc-0-71893cbf');
});

test('webhook signature check', async () => {
  const secret = 's3cret', body = '{"a":1}';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))).toString('base64');
  assert.equal(await verifyWebhook(body, sig, secret), true);
  assert.equal(await verifyWebhook(body + ' ', sig, secret), false);
});

test('oauth query check', async () => {
  const secret = 'abc';
  const msg = 'code=1&shop=amin04-qp.myshopify.com&state=x&timestamp=2';
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const hex = Buffer.from(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(msg))).toString('hex');
  const p = new URLSearchParams(`shop=amin04-qp.myshopify.com&timestamp=2&code=1&state=x&hmac=${hex}`);
  assert.equal(await verifyQuery(p, secret), true);
  p.set('code', '2');
  assert.equal(await verifyQuery(p, secret), false);
});

test('status, courier link and items', () => {
  assert.equal(startStatus({ financial_status: 'pending' }), 'Confirmation pending');
  assert.equal(startStatus({ financial_status: 'paid' }), 'Confirmed');
  assert.equal(courierUrl('PostEx', '27476410002032'), 'https://postex.pk/tracking?cn=27476410002032');
  assert.equal(courierUrl('TCS', '1', 'https://x'), 'https://x');
  assert.equal(orderItems({ line_items: [{ title: 'Vintage Oval', variant_title: 'Black-Silver', quantity: 1 }, { title: 'Wallet', variant_title: 'Default Title', quantity: 2 }] }),
    'Vintage Oval (Black-Silver) × 1\nWallet × 2');
});
