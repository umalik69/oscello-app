import test from 'node:test';
import assert from 'node:assert/strict';
import { waStatusWebhook, metaSignatureOk } from '../src/whatsapp.js';

async function sign(raw, secret) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(raw)));
  return 'sha256=' + [...sig].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function db(rows) {
  return {
    rows,
    prepare(sql) {
      const st = { args: [], bind(...a) { st.args = a; return st; },
        async run() {
          if (sql.startsWith('UPDATE')) {
            const id = st.args[st.args.length - 1]; const r = rows.find((x) => x.id === id);
            if (sql.includes('ok = 0')) { r.ok = 0; r.status = st.args[0]; r.info = st.args[1]; } else { r.status = st.args[0]; r.info = st.args[1]; }
          }
          return {};
        },
        async first() { return rows.find((x) => x.wamid === st.args[0]) || null; } };
      return st;
    },
  };
}

test('Meta verify handshake needs the verify token', async () => {
  const env = { WA_VERIFY_TOKEN: 'vt' };
  const ok = await waStatusWebhook(new Request('https://w/wa/webhook?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42'), env, new URL('https://w/wa/webhook?hub.mode=subscribe&hub.verify_token=vt&hub.challenge=42'));
  assert.equal(await ok.text(), '42');
  const bad = await waStatusWebhook(new Request('https://w/x'), env, new URL('https://w/wa/webhook?hub.mode=subscribe&hub.verify_token=no&hub.challenge=42'));
  assert.equal(bad.status, 403);
});

test('delivery reports update the log; failed shows the reason; unsigned posts are refused', async () => {
  const rows = [{ id: 1, wamid: 'wamid.A', ok: 1, status: null, info: 'Order message sent' }, { id: 2, wamid: 'wamid.B', ok: 1, status: null, info: 'Order message sent' }];
  const env = { WA_APP_SECRET: 'sec', DB: db(rows) };
  const body = JSON.stringify({ entry: [{ changes: [{ value: { statuses: [
    { id: 'wamid.A', status: 'read' }, { id: 'wamid.A', status: 'delivered' },
    { id: 'wamid.B', status: 'failed', errors: [{ code: 131049, title: 'Message not delivered to maintain healthy ecosystem engagement' }] },
  ] } }] }] });
  const u = new URL('https://w/wa/webhook');
  const no = await waStatusWebhook(new Request(u, { method: 'POST', body }), env, u);
  assert.equal(no.status, 401);
  const r = await waStatusWebhook(new Request(u, { method: 'POST', body, headers: { 'x-hub-signature-256': await sign(body, 'sec') } }), env, u);
  assert.equal(r.status, 200);
  assert.equal(rows[0].info, 'Delivered and read');
  assert.equal(rows[1].ok, 0);
  assert.match(rows[1].info, /131049/);
  assert.equal(await metaSignatureOk('x', 'sha256=00', 'sec'), false);
});

test('a billing failure raises the alert; a later delivery clears it', async () => {
  const { raiseAlert, currentAlert } = await import('../src/whatsapp.js');
  let alert = null; const rows = [{ id: 1, wamid: 'w1', ok: 1, status: null, info: '' }, { id: 2, wamid: 'w2', ok: 1, status: null, info: '' }];
  const DB = { prepare(sql) { const st = { a: [], bind(...x) { st.a = x; return st; },
    async run() {
      if (sql.startsWith('INSERT OR REPLACE INTO wa_alert')) alert = { code: st.a[0], info: st.a[1], at: 'now' };
      else if (sql.startsWith('DELETE FROM wa_alert')) alert = null;
      else if (sql.startsWith('UPDATE wa_messages')) { const r = rows.find((x) => x.id === st.a[st.a.length - 1]); r.status = st.a[0]; r.info = st.a[1]; }
      return {};
    },
    async first() { if (sql.includes('FROM wa_alert')) return alert; return rows.find((x) => x.wamid === st.a[0]) || null; },
    async all() { return { results: [] }; } }; return st; } };
  const env = { WA_APP_SECRET: 'sec', DB };
  const post = async (statuses) => {
    const body = JSON.stringify({ entry: [{ changes: [{ value: { statuses } }] }] });
    const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('sec'), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    const sig = 'sha256=' + [...new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body)))].map((b) => b.toString(16).padStart(2, '0')).join('');
    const u = new URL('https://w/wa/webhook');
    return waStatusWebhook(new Request(u, { method: 'POST', body, headers: { 'x-hub-signature-256': sig } }), env, u);
  };
  await post([{ id: 'w1', status: 'failed', errors: [{ code: 131042, title: 'Business eligibility payment issue' }] }]);
  assert.match((await currentAlert(env)).info, /billing/);
  await post([{ id: 'w2', status: 'delivered' }]);
  assert.equal(await currentAlert(env), null);
  await raiseAlert(env, 131026, 'x');
  assert.equal(await currentAlert(env), null);
});
