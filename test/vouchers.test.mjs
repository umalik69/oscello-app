import test from 'node:test';
import assert from 'node:assert/strict';
import worker from '../src/index.js';
import { randomCode, waNumber, checkInput, createVoucher, voucherPage } from '../src/vouchers.js';
import { makeSession, checkSession } from '../src/lib.js';

test('codes look like OSC-XXXX and avoid confusing letters', () => {
  for (let i = 0; i < 200; i++) assert.match(randomCode(), /^OSC-[A-HJ-NP-Z2-9]{4}$/);
});

test('WhatsApp number in any format', () => {
  assert.equal(waNumber('0300 1234567'), '923001234567');
  assert.equal(waNumber('+92-300-1234567'), '923001234567');
  assert.equal(waNumber(''), '');
});

test('form checks', () => {
  assert.ok(checkInput({ name: '', percent: 10, days: 7, reason: 'Unboxing video' }).error);
  assert.ok(checkInput({ name: 'Ali', percent: 50, days: 7, reason: 'Unboxing video' }).error);
  assert.deepEqual(checkInput({ name: ' Ali ', phone: '0300', percent: '15', days: '30', reason: 'Review video' }),
    { name: 'Ali', phone: '0300', percent: 15, days: 30, reason: 'Review video' });
});

test('session pass works and expires', async () => {
  const t = await makeSession('s', 'shop', 0);
  assert.equal(await checkSession('s', 'shop', t, 1000), true);
  assert.equal(await checkSession('s', 'other', t, 1000), false);
  assert.equal(await checkSession('s', 'shop', t, 13 * 3600 * 1000), false);
});

test('voucher: one use, ends on time, no stacking', async () => {
  let sent;
  const gql = async (env, q, v) => { sent = v.d; return { discountCodeBasicCreate: { codeDiscountNode: { id: 'gid://shopify/DiscountCodeNode/1' }, userErrors: [] } }; };
  const db = { prepare: () => ({ run: async () => ({}), bind: () => ({ run: async () => ({}) }) }) };
  const r = await createVoucher({ DB: db }, gql, { name: 'Ahmed', phone: '0300 1234567', percent: 10, days: 7, reason: 'Unboxing video' });
  assert.match(r.code, /^OSC-/);
  assert.equal(r.wa, '923001234567');
  assert.equal(sent.usageLimit, 1);
  assert.equal(sent.appliesOncePerCustomer, true);
  assert.equal(sent.customerGets.value.percentage, 0.1);
  assert.equal(sent.combinesWith.orderDiscounts, false);
  const days = (new Date(sent.endsAt) - new Date(sent.startsAt)) / 86400000;
  assert.equal(Math.round(days), 7);
});

test('voucher API refuses calls without the admin pass', async () => {
  const env = { SHOP: 'amin04-qp.myshopify.com', SHOPIFY_CLIENT_SECRET: 'x' };
  const res = await worker.fetch(new Request('https://w.dev/api/vouchers'), env);
  assert.equal(res.status, 401);
});

test('voucher page builds valid script', () => {
  const html = voucherPage('123.abc');
  const js = html.split('<script>')[1].split('</script>')[0];
  assert.doesNotThrow(() => new Function(js));
  assert.ok(html.includes('"123.abc"'));
});
