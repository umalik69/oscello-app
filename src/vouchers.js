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
</style>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Jost:wght@400;500;600&display=swap" rel="stylesheet">
<div class="wrap">
  <form class="card" id="f">
    <h2>New voucher</h2>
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
      el.innerHTML = '<table><tr><th>Code</th><th>Customer</th><th>Off</th><th>Reason</th><th>Status</th></tr>' +
        j.vouchers.map(function (v) { return '<tr><td><b>' + esc(v.code) + '</b></td><td>' + esc(v.name) + '</td><td>' + v.percent + '%</td><td>' + esc(v.reason) + '</td><td><span class="st ' + v.status + '">' + v.status + '</span></td></tr>'; }).join('') + '</table>';
    }).catch(function (e) { document.getElementById('list').textContent = e.message; });
  }
  function rr(c, x, y, w, h, r) { c.beginPath(); c.moveTo(x + r, y); c.arcTo(x + w, y, x + w, y + h, r); c.arcTo(x + w, y + h, x, y + h, r); c.arcTo(x, y + h, x, y, r); c.arcTo(x, y, x + w, y, r); c.closePath(); }
  function draw(v) {
    var c = document.getElementById('cv').getContext('2d');
    var g = c.createLinearGradient(0, 0, 1080, 1080); g.addColorStop(0, '#2A1450'); g.addColorStop(.55, '#4B2580'); g.addColorStop(1, '#8E52D6');
    c.fillStyle = g; c.fillRect(0, 0, 1080, 1080);
    c.fillStyle = 'rgba(255,255,255,.06)'; c.beginPath(); c.arc(930, 150, 260, 0, 7); c.fill();
    c.fillStyle = '#fff'; c.font = '500 44px Jost, Arial, sans-serif'; c.letterSpacing = '14px'; c.fillText('OSCELLO', 96, 150); c.letterSpacing = '0px';
    c.fillStyle = '#D6A8F8'; c.font = '400 44px Jost, Arial, sans-serif'; c.fillText('A gift for ' + v.name, 96, 330);
    c.fillStyle = '#fff'; c.font = '600 190px Jost, Arial, sans-serif'; c.fillText(v.percent + '% off', 90, 520);
    c.fillStyle = 'rgba(255,255,255,.85)'; c.font = '400 40px Jost, Arial, sans-serif'; c.fillText('your next order at oscello.com', 96, 600);
    c.fillStyle = '#fff'; rr(c, 96, 680, 560, 140, 30); c.fill();
    c.fillStyle = '#3A1C63'; c.font = '600 76px Jost, Arial, sans-serif'; c.letterSpacing = '8px'; c.fillText(v.code, 136, 778); c.letterSpacing = '0px';
    c.fillStyle = 'rgba(255,255,255,.75)'; c.font = '400 34px Jost, Arial, sans-serif'; c.fillText('One use only · valid until ' + day(v.endsAt), 96, 900);
  }
  var cur = null;
  document.getElementById('f').addEventListener('submit', function (e) {
    e.preventDefault();
    var err = document.getElementById('err'); err.hidden = true;
    var btn = document.getElementById('go'); btn.disabled = true; btn.textContent = 'Making voucher…';
    var body = { name: document.getElementById('n').value, phone: document.getElementById('p').value, percent: pick.percent, days: pick.days, reason: pick.reason };
    api('/api/vouchers', { method: 'POST', body: JSON.stringify(body) }).then(function (v) {
      cur = Object.assign({ name: body.name.trim(), percent: body.percent }, v);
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
