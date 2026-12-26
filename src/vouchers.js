// Oscello Vouchers: a page inside Shopify admin that makes one-time discount codes for customers.
// Each code: random (OSC-XXXX), one use only, ends after the chosen days, does not stack with other discounts.

import { normPhone } from './lib.js';

const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O or 1/I, easy to read on WhatsApp

export function randomCode() {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return 'OSC-' + [...bytes].map((b) => ALPHABET[b % ALPHABET.length]).join('');
}

export function waNumber(phone) {
  const d = normPhone(phone);
  return d.length === 10 ? '92' + d : '';
}

const PERCENTS = [10, 15, 20, 25];
const DAYS = [7, 15, 30];
const REASONS = ['Unboxing video', 'Review video', 'Our mistake', 'Loyal customer'];

export function checkInput(b) {
  const name = String(b.name || '').trim().slice(0, 60);
  const percent = Number(b.percent);
  const days = Number(b.days);
  const reason = REASONS.includes(b.reason) ? b.reason : '';
  if (!name) return { error: 'Please write the customer name.' };
  if (!PERCENTS.includes(percent)) return { error: 'Choose a discount.' };
  if (!DAYS.includes(days)) return { error: 'Choose how long the voucher works.' };
  if (!reason) return { error: 'Choose a reason.' };
  return { name, percent, days, reason, phone: String(b.phone || '').trim().slice(0, 20) };
}

async function table(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS vouchers (
    code TEXT PRIMARY KEY, discount_id TEXT, name TEXT, phone TEXT, percent INTEGER,
    reason TEXT, ends_at TEXT, created_at TEXT)`).run();
}

export async function createVoucher(env, gql, input) {
  await table(env);
  const now = new Date();
  const endsAt = new Date(now.getTime() + input.days * 86400000);
  for (let attempt = 0; attempt < 3; attempt++) {
    const code = randomCode();
    const d = await gql(env, `mutation($d: DiscountCodeBasicInput!) {
      discountCodeBasicCreate(basicCodeDiscount: $d) { codeDiscountNode { id } userErrors { field message } } }`, {
      d: {
        title: `Voucher ${code} · ${input.name} · ${input.reason}`,
        code,
        startsAt: now.toISOString(),
        endsAt: endsAt.toISOString(),
        context: { all: 'ALL' },
        customerGets: { value: { percentage: input.percent / 100 }, items: { all: true } },
        usageLimit: 1,
        appliesOncePerCustomer: true,
        combinesWith: { orderDiscounts: false, productDiscounts: false, shippingDiscounts: true },
        tags: ['oscello-voucher'],
      },
    });
    const r = d.discountCodeBasicCreate;
    if (r.userErrors.length) {
      if (r.userErrors.some((e) => /unique|taken|already/i.test(e.message))) continue; // same code exists, try another
      throw new Error(r.userErrors.map((e) => e.message).join('; '));
    }
    await env.DB.prepare(`INSERT INTO vouchers (code, discount_id, name, phone, percent, reason, ends_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).bind(code, r.codeDiscountNode.id, input.name, input.phone, input.percent,
      input.reason, endsAt.toISOString(), now.toISOString()).run();
    return { code, endsAt: endsAt.toISOString(), wa: waNumber(input.phone) };
  }
  throw new Error('Could not make a new code. Please try again.');
}

export async function listVouchers(env, gql) {
  await table(env);
  const { results } = await env.DB.prepare('SELECT * FROM vouchers ORDER BY created_at DESC LIMIT 20').all();
  const rows = results || [];
  if (!rows.length) return [];
  const d = await gql(env, `query($ids: [ID!]!) { nodes(ids: $ids) {
    ... on DiscountCodeNode { id codeDiscount { ... on DiscountCodeBasic { asyncUsageCount status } } } } }`,
    { ids: rows.map((r) => r.discount_id) });
  const byId = Object.fromEntries((d.nodes || []).filter(Boolean).map((n) => [n.id, n.codeDiscount || {}]));
  return rows.map((r) => {
    const s = byId[r.discount_id];
    let status = 'Waiting';
    if (!s) status = 'Deleted';
    else if (s.asyncUsageCount > 0) status = 'Used';
    else if (s.status === 'EXPIRED') status = 'Expired';
    return { code: r.code, name: r.name, percent: r.percent, reason: r.reason, endsAt: r.ends_at, status };
  });
}

export async function deleteVoucher(env, gql, code) {
  await table(env);
  const row = await env.DB.prepare('SELECT discount_id FROM vouchers WHERE code = ?').bind(code).first();
  if (!row) return { ok: true };
  const d = await gql(env, `mutation($id: ID!) { discountCodeDelete(id: $id) { deletedCodeDiscountId userErrors { message } } }`, { id: row.discount_id });
  const ue = d.discountCodeDelete.userErrors;
  if (ue.length && !ue.some((e) => /not exist|not found/i.test(e.message))) throw new Error(ue.map((e) => e.message).join('; '));
  await env.DB.prepare('DELETE FROM vouchers WHERE code = ?').bind(code).run();
  return { ok: true };
}

export async function findOrder(env, gql, number) {
  const n = String(number || '').replace(/\D/g, '');
  if (!n) return { error: 'Write the order number.' };
  const d = await gql(env, `query($q: String!) { orders(first: 1, query: $q) { nodes {
    name phone
    customer { firstName lastName defaultPhoneNumber { phoneNumber } }
    shippingAddress { firstName lastName phone } billingAddress { phone } } } }`, { q: `name:#${n}` });
  const o = d.orders.nodes[0];
  if (!o) return { error: `Order #${n} not found.` };
  const c = o.customer || {};
  const sa = o.shippingAddress || {};
  const name = [c.firstName || sa.firstName, c.lastName || sa.lastName].filter(Boolean).join(' ');
  const phone = o.phone || sa.phone || (o.billingAddress && o.billingAddress.phone) || (c.defaultPhoneNumber && c.defaultPhoneNumber.phoneNumber) || '';
  return { order: o.name, name, phone };
}

export function voucherPage(session) {
  return `
<style>
  *{box-sizing:border-box}
  body{margin:0;background:#F6F1FC;font-family:'Jost',system-ui,sans-serif;color:#24123D}
  .wrap{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;max-width:1100px;margin:0 auto;padding:16px}
  @media(min-width:900px){.wrap{grid-template-columns:400px minmax(0,1fr)}}
  .card{background:#fff;border-radius:18px;padding:20px;box-shadow:0 10px 30px -24px rgba(58,28,99,.6)}
  h2{margin:0 0 14px;font-size:22px;font-weight:500}
  label{display:block;font-size:13px;color:#6b5a84;margin:12px 0 6px}
  input{width:100%;font:inherit;padding:11px 12px;border:1px solid #ddd2ee;border-radius:12px}
  .row{display:grid;grid-template-columns:1fr 1fr;gap:10px}
  .chips{display:flex;flex-wrap:wrap;gap:8px}
  .chip{border:1px solid #ddd2ee;background:#fff;border-radius:30px;padding:8px 14px;font:inherit;font-size:14px;cursor:pointer;color:#3A1C63}
  .chip.on{background:linear-gradient(120deg,#4B2580,#9A5CE0);color:#fff;border-color:transparent}
  .go{width:100%;margin-top:18px;padding:14px;border:0;border-radius:30px;background:linear-gradient(120deg,#3A1C63,#6E3DB3);color:#fff;font:inherit;font-size:16px;cursor:pointer}
  .go[disabled]{opacity:.6}
  .note{font-size:12px;color:#8a7aa3;margin-top:8px}
  .err{color:#B3261E;font-size:14px;margin-top:10px}
  .result{display:grid;grid-template-columns:minmax(0,1fr);gap:16px;align-items:start}
  @media(min-width:700px){.result{grid-template-columns:minmax(0,1.1fr) minmax(0,1fr)}}
  canvas{width:100%;height:auto;border-radius:16px;display:block}
  .code{font-size:30px;letter-spacing:.12em;font-weight:600;color:#3A1C63;margin:6px 0 14px}
  .btn{display:block;width:100%;text-align:center;padding:12px;border-radius:30px;border:1px solid #ddd2ee;background:#fff;font:inherit;color:#24123D;text-decoration:none;cursor:pointer;margin-bottom:10px}
  .btn.wa{background:#1FA855;color:#fff;border-color:transparent}
  table{width:100%;border-collapse:collapse;font-size:14px}
  th{text-align:left;color:#8a7aa3;font-weight:400;padding:8px 6px;border-bottom:1px solid #eee}
  td{padding:9px 6px;border-bottom:1px solid #f3eef9}
  .st{padding:2px 10px;border-radius:20px;font-size:12px}
  .Used{background:#E6F6EC;color:#1B7A3A}.Waiting{background:#EFE6FB;color:#4B2580}.Expired,.Deleted{background:#f2f2f2;color:#777}
  .empty{color:#8a7aa3;font-size:14px}
  .find{display:grid;grid-template-columns:1fr auto;gap:8px}
  .hint{font-size:13px;margin:6px 0 0;color:#4B2580}.hint.bad{color:#B3261E}
  .del{border:0;background:none;color:#B3261E;cursor:pointer;font:inherit;font-size:13px;padding:4px 6px}
  .stat{display:grid;gap:8px;font-size:14px}.stat div{display:flex;justify-content:space-between;gap:10px;border-bottom:1px solid #f3eef9;padding:6px 0}
  .yes{color:#1B7A3A}.no{color:#B3261E}
  .pxrow{display:grid;grid-template-columns:1fr auto;gap:8px;margin-top:10px}
  pre{white-space:pre-wrap;font-size:13px;background:#F6F1FC;border-radius:12px;padding:10px;margin:10px 0 0}
</style>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Jost:wght@400;500;600&display=swap" rel="stylesheet">
<div class="wrap">
  <form class="card" id="f">
    <h2>New voucher</h2>
    <label for="o">Order number (fills name and number)</label>
    <div class="find"><input id="o" inputmode="numeric" placeholder="e.g. 8475" autocomplete="off"><button type="button" class="chip" id="findbtn">Find</button></div>
    <p class="hint" id="findmsg" hidden></p>
    <div class="row">
      <div><label for="n">Customer name</label><input id="n" autocomplete="off" required></div>
      <div><label for="p">WhatsApp number</label><input id="p" inputmode="tel" placeholder="0300 1234567"></div>
    </div>
    <label>Discount</label><div class="chips" data-k="percent"><button type="button" class="chip on" data-v="10">10%</button><button type="button" class="chip" data-v="15">15%</button><button type="button" class="chip" data-v="20">20%</button><button type="button" class="chip" data-v="25">25%</button></div>
    <label>Valid for</label><div class="chips" data-k="days"><button type="button" class="chip on" data-v="7">7 days</button><button type="button" class="chip" data-v="15">15 days</button><button type="button" class="chip" data-v="30">30 days</button></div>
    <label>Reason (for your records)</label><div class="chips" data-k="reason"><button type="button" class="chip on" data-v="Unboxing video">Unboxing video</button><button type="button" class="chip" data-v="Review video">Review video</button><button type="button" class="chip" data-v="Our mistake">Our mistake</button><button type="button" class="chip" data-v="Loyal customer">Loyal customer</button></div>
    <button class="go" id="go">Generate voucher</button>
    <p class="err" id="err" hidden></p>
    <p class="note">Each code is new and random, works once, and stops after the end date. It does not join with other discounts.</p>
  </form>
  <div style="display:grid;gap:16px;align-content:start">
    <div class="card" id="out" hidden>
      <div class="result">
        <canvas id="cv" width="1080" height="1080"></canvas>
        <div>
          <div class="note">Voucher image · 1080×1080</div>
          <div class="code" id="code"></div>
          <button class="btn" id="copy" type="button">Copy code</button>
          <button class="btn" id="dl" type="button">Download image</button>
          <button class="btn" id="share" type="button" hidden>Share image</button>
          <a class="btn wa" id="wa" target="_blank" rel="noopener">Send on WhatsApp</a>
          <p class="note">Send on WhatsApp opens the chat with the message and code. To send the picture too, download it and attach it in the chat.</p>
        </div>
      </div>
    </div>
    <div class="card"><h2 style="font-size:18px">Recent vouchers</h2><div id="list" class="empty">Loading…</div></div>
    <div class="card"><h2 style="font-size:18px">App check</h2><div class="stat" id="stat">Checking…</div>
      <label for="cn">PostEx tracking number</label>
      <div class="pxrow"><input id="cn" inputmode="numeric" placeholder="e.g. 27476410002032"><button type="button" class="chip" id="pxbtn">Check</button></div>
      <pre id="pxout" hidden></pre>
      <label for="wan" style="margin-top:14px">WhatsApp test: order number</label>
      <div class="pxrow"><input id="wan" inputmode="numeric" placeholder="e.g. 8479"><input id="wato" inputmode="tel" placeholder="Send to 03xx…"><button type="button" class="chip" id="wabtn">Send test</button></div>
      <pre id="waout" hidden></pre></div>
  </div>
</div>
<script>
(function () {
  var S = ${JSON.stringify(session)};
  var pick = { percent: '10', days: '7', reason: 'Unboxing video' };
  document.querySelectorAll('.chips').forEach(function (g) {
    g.addEventListener('click', function (e) {
      var b = e.target.closest('.chip'); if (!b) return;
      g.querySelectorAll('.chip').forEach(function (x) { x.classList.toggle('on', x === b); });
      pick[g.dataset.k] = b.dataset.v;
    });
  });
  function api(path, opts) {
    opts = opts || {}; opts.headers = Object.assign({ 'x-osc-session': S, 'content-type': 'application/json' }, opts.headers || {});
    return fetch(path, opts).then(function (r) { return r.json().then(function (j) { if (!r.ok) throw new Error(j.error || 'Error'); return j; }); });
  }
  function esc(s) { return String(s).replace(/[&<>"]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); }
  function day(iso) { return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' }); }
  function load() {
    api('/api/vouchers').then(function (j) {
      var el = document.getElementById('list');
      if (!j.vouchers.length) { el.textContent = 'No vouchers yet.'; return; }
      el.className = '';
      el.innerHTML = '<table><tr><th>Code</th><th>Customer</th><th>Off</th><th>Reason</th><th>Status</th><th></th></tr>' +
        j.vouchers.map(function (v) { return '<tr><td><b>' + esc(v.code) + '</b></td><td>' + esc(v.name) + '</td><td>' + v.percent + '%</td><td>' + esc(v.reason) + '</td><td><span class="st ' + v.status + '">' + v.status + '</span></td><td>' + (v.status === 'Used' ? '' : '<button type="button" class="del" data-del="' + esc(v.code) + '">Delete</button>') + '</td></tr>'; }).join('') + '</table>';
    }).catch(function (e) { document.getElementById('list').textContent = e.message; });
  }
  document.getElementById('list').addEventListener('click', function (e) {
    var b = e.target.closest('[data-del]'); if (!b) return;
    var code = b.dataset.del;
    if (!confirm('Delete voucher ' + code + '? It will stop working on the store too.')) return;
    b.disabled = true; b.textContent = 'Deleting…';
    api('/api/vouchers?code=' + encodeURIComponent(code), { method: 'DELETE' }).then(load).catch(function (e2) { alert(e2.message); b.disabled = false; b.textContent = 'Delete'; });
  });
  function findOrder() {
    var n = document.getElementById('o').value, m = document.getElementById('findmsg');
    if (!n.trim()) return;
    m.hidden = false; m.className = 'hint'; m.textContent = 'Looking for order…';
    api('/api/order?n=' + encodeURIComponent(n)).then(function (j) {
      if (j.name) document.getElementById('n').value = j.name;
      if (j.phone) document.getElementById('p').value = j.phone;
      m.textContent = 'Found ' + j.order + (j.name ? ' · ' + j.name : '') + (j.phone ? '' : ' (no phone on this order)');
    }).catch(function (e2) { m.className = 'hint bad'; m.textContent = e2.message; });
  }
  document.getElementById('findbtn').addEventListener('click', findOrder);
  document.getElementById('o').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); findOrder(); } });
  function showStatus(j) {
    var row = function (k, ok, t) { return '<div><span>' + k + '</span><b class="' + (ok ? 'yes' : 'no') + '">' + t + '</b></div>'; };
    var allOn = ['ORDERS_CREATE', 'FULFILLMENTS_CREATE', 'ORDERS_CANCELLED'].every(function (t) { return j.webhooks.indexOf(t) > -1; });
    document.getElementById('stat').innerHTML = (allOn ? '' : '<button type="button" class="go" id="whbtn" style="margin:0 0 6px">Turn on order updates</button>') +
      (j.errors && j.errors.length ? '<pre>' + esc(j.errors.join('\\n')) + '</pre>' : '') +
      row('New orders → tracking page', j.webhooks.indexOf('ORDERS_CREATE') > -1, j.webhooks.indexOf('ORDERS_CREATE') > -1 ? 'On' : 'Off') +
      row('Fulfilled → Dispatched', j.webhooks.indexOf('FULFILLMENTS_CREATE') > -1, j.webhooks.indexOf('FULFILLMENTS_CREATE') > -1 ? 'On' : 'Off') +
      row('Cancelled → Cancelled', j.webhooks.indexOf('ORDERS_CANCELLED') > -1, j.webhooks.indexOf('ORDERS_CANCELLED') > -1 ? 'On' : 'Off') +
      row('PostEx token', j.postex !== false, j.postex !== false ? 'Added' : 'Missing') +
      row('WhatsApp order message', !!(j.wa && j.wa.ready), j.wa && j.wa.ready ? 'On' : (j.wa && j.wa.missing ? 'Needs ' + j.wa.missing : 'Off')) +
      ((j.wa && j.wa.last && j.wa.last.length) ? '<pre>' + esc(j.wa.last.map(function (m) { return m.sent_at + '  ' + m.order_name + '  ' + m.phone + '  ' + m.info; }).join('\\n')) + '</pre>' : '');
    var wb = document.getElementById('whbtn');
    if (wb) wb.addEventListener('click', function () {
      wb.disabled = true; wb.textContent = 'Turning on…';
      api('/api/webhooks', { method: 'POST' }).then(showStatus).catch(function (e2) { wb.disabled = false; wb.textContent = 'Turn on order updates'; alert(e2.message); });
    });
  }
  api('/api/status').then(showStatus).catch(function (e2) { document.getElementById('stat').textContent = e2.message; });
  document.getElementById('pxbtn').addEventListener('click', function () {
    var out = document.getElementById('pxout'), cn = document.getElementById('cn').value.trim();
    if (!cn) return; out.hidden = false; out.textContent = 'Asking PostEx…';
    api('/api/postex?cn=' + encodeURIComponent(cn)).then(function (j) {
      out.textContent = 'Status: ' + (j.status || '-') + (j.delivered ? '  (Delivered)' : '') + '\\n' + (j.history || []).join('\\n');
    }).catch(function (e2) { out.textContent = e2.message; });
  });
  document.getElementById('wabtn').addEventListener('click', function () {
    var out = document.getElementById('waout'), n = document.getElementById('wan').value.trim(), to = document.getElementById('wato').value.trim();
    if (!n || !to) return; out.hidden = false; out.textContent = 'Sending…';
    api('/api/wa-test?n=' + encodeURIComponent(n) + '&to=' + encodeURIComponent(to), { method: 'POST' }).then(function (j) {
      out.textContent = j.ok ? 'Sent. Check WhatsApp on ' + to + '.' : (j.error || 'Not sent');
    }).catch(function (e2) { out.textContent = e2.message; });
  });
  function rr(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
  var LINES = { 'Unboxing video': 'Thank you for your unboxing video', 'Review video': 'Thank you for your review', 'Our mistake': 'Sorry for the trouble, this one is on us', 'Loyal customer': 'Thank you for shopping with us again' };
  function draw(v) {
    var c = document.getElementById('cv').getContext('2d'), W = 1080, F = 'Jost, Arial, sans-serif';
    c.clearRect(0, 0, W, W);
    var bg = c.createLinearGradient(0, 0, W, W); bg.addColorStop(0, '#F3E8FD'); bg.addColorStop(1, '#E2C8FA');
    c.fillStyle = bg; c.fillRect(0, 0, W, W);
    // ticket body with notches
    var x = 70, y = 110, w = 940, h = 860, r = 44, ny = 650, nr = 34;
    c.save(); c.shadowColor = 'rgba(58,28,99,.35)'; c.shadowBlur = 50; c.shadowOffsetY = 24;
    c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r);
    c.lineTo(x + w, ny - nr); c.arc(x + w, ny, nr, -Math.PI / 2, Math.PI / 2, true);
    c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r);
    c.lineTo(x, ny + nr); c.arc(x, ny, nr, Math.PI / 2, -Math.PI / 2, true);
    c.arcTo(x, y, x + w, y, r); c.closePath();
    var g = c.createLinearGradient(x, y, x + w, y + h); g.addColorStop(0, '#1E0A3C'); g.addColorStop(.5, '#4B2580'); g.addColorStop(1, '#9A5CE0');
    c.fillStyle = g; c.fill(); c.restore();
    c.save(); c.clip();
    // soft glows
    var gl = c.createRadialGradient(880, 220, 10, 880, 220, 360); gl.addColorStop(0, 'rgba(255,214,140,.35)'); gl.addColorStop(1, 'rgba(255,214,140,0)');
    c.fillStyle = gl; c.fillRect(x, y, w, h);
    var gl2 = c.createRadialGradient(200, 900, 10, 200, 900, 380); gl2.addColorStop(0, 'rgba(214,168,248,.35)'); gl2.addColorStop(1, 'rgba(214,168,248,0)');
    c.fillStyle = gl2; c.fillRect(x, y, w, h);
    // fine diagonal lines
    c.strokeStyle = 'rgba(255,255,255,.05)'; c.lineWidth = 2;
    for (var i = -W; i < W * 2; i += 36) { c.beginPath(); c.moveTo(i, y); c.lineTo(i + 500, y + h); c.stroke(); }
    c.restore();
    var gold = c.createLinearGradient(130, 0, 700, 0); gold.addColorStop(0, '#F6DFA4'); gold.addColorStop(.5, '#E7BE6A'); gold.addColorStop(1, '#FBE9BE');
    c.fillStyle = '#fff'; c.font = '500 40px ' + F; c.letterSpacing = '16px'; c.fillText('OSCELLO', 130, 200); c.letterSpacing = '0px';
    c.fillStyle = gold; c.font = '500 26px ' + F; c.letterSpacing = '6px'; c.textAlign = 'right'; c.fillText('GIFT VOUCHER', x + w - 60, 200); c.textAlign = 'left'; c.letterSpacing = '0px';
    c.fillStyle = 'rgba(255,255,255,.8)'; c.font = '400 40px ' + F; c.fillText('A gift for ' + v.name, 130, 320);
    c.fillStyle = gold; c.font = '600 200px ' + F; c.fillText(v.percent + '%', 122, 510);
    var pw = c.measureText(v.percent + '%').width;
    c.fillStyle = '#fff'; c.font = '500 86px ' + F; c.fillText('OFF', 150 + pw, 510);
    c.fillStyle = 'rgba(255,255,255,.82)'; c.font = '400 36px ' + F; c.fillText((LINES[v.reason] || 'Your next order at oscello.com'), 130, 580);
    // dashed tear line
    c.setLineDash([16, 14]); c.strokeStyle = 'rgba(255,255,255,.35)'; c.lineWidth = 3;
    c.beginPath(); c.moveTo(x + nr + 16, ny); c.lineTo(x + w - nr - 16, ny); c.stroke(); c.setLineDash([]);
    // code box
    c.fillStyle = '#fff'; rr(c, 130, 700, 540, 130, 26); c.fill();
    c.fillStyle = '#7a6a92'; c.font = '500 22px ' + F; c.letterSpacing = '5px'; c.fillText('YOUR CODE', 162, 744); c.letterSpacing = '0px';
    c.fillStyle = '#2A1450'; c.font = '600 64px ' + F; c.letterSpacing = '7px'; c.fillText(v.code, 160, 808); c.letterSpacing = '0px';
    c.fillStyle = gold; c.font = '500 30px ' + F; c.fillText('oscello.com', 720, 760);
    c.fillStyle = 'rgba(255,255,255,.75)'; c.font = '400 26px ' + F; c.fillText('One use only', 720, 800);
    c.fillText('Valid until ' + day(v.endsAt), 720, 836);
    c.fillStyle = 'rgba(255,255,255,.6)'; c.font = '400 26px ' + F; c.fillText('Use it at checkout on your next order.', 130, 910);
  }
  var cur = null;
  document.getElementById('f').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = document.getElementById('err'); err.hidden = true;
    var btn = document.getElementById('go'); btn.disabled = true; btn.textContent = 'Making voucher…';
    var body = { name: document.getElementById('n').value, phone: document.getElementById('p').value, percent: pick.percent, days: pick.days, reason: pick.reason };
    api('/api/vouchers', { method: 'POST', body: JSON.stringify(body) }).then(function (v) {
      cur = Object.assign({ name: body.name.trim(), percent: body.percent, reason: body.reason }, v);
      document.getElementById('out').hidden = false;
      document.getElementById('code').textContent = v.code;
      (document.fonts ? document.fonts.load('600 76px Jost, Arial, sans-serif') : Promise.resolve()).then(function () { draw(cur); });
      var msg = 'Hi ' + cur.name + ', thank you for shopping with Oscello! Here is your ' + cur.percent + '% off voucher for your next order: ' + v.code + '\\nUse it at checkout on oscello.com. It works once and is valid until ' + day(v.endsAt) + '.';
      var wa = document.getElementById('wa');
      wa.href = 'https://wa.me/' + (v.wa || '') + '?text=' + encodeURIComponent(msg);
      load();
    }).catch(function (e2) { err.textContent = e2.message; err.hidden = false; })
      .finally(function () { btn.disabled = false; btn.textContent = 'Generate voucher'; });
  });
  document.getElementById('copy').addEventListener('click', function () {
    if (!cur) return; var b = this;
    navigator.clipboard.writeText(cur.code).then(function () { b.textContent = 'Copied'; setTimeout(function () { b.textContent = 'Copy code'; }, 1500); });
  });
  function blob() { return new Promise(function (r) { document.getElementById('cv').toBlob(r, 'image/png'); }); }
  document.getElementById('dl').addEventListener('click', function () {
    if (!cur) return;
    blob().then(function (b) { var a = document.createElement('a'); a.href = URL.createObjectURL(b); a.download = cur.code + '.png'; a.click(); });
  });
  var sh = document.getElementById('share');
  if (navigator.canShare) sh.hidden = false;
  sh.addEventListener('click', function () {
    if (!cur) return;
    blob().then(function (b) {
      var file = new File([b], cur.code + '.png', { type: 'image/png' });
      if (navigator.canShare({ files: [file] })) navigator.share({ files: [file], text: 'Your Oscello voucher: ' + cur.code });
    });
  });
  load();
})();
</script>`;
}
