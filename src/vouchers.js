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
  .chip.on{background:linear-gradient(120deg,#4B2580 0%,#8E52D6 100%);color:#fff;border-color:transparent}
  .go{width:100%;margin-top:18px;padding:14px;border:0;border-radius:30px;background:linear-gradient(120deg,#4B2580 0%,#8E52D6 100%);color:#fff;font:inherit;font-size:16px;cursor:pointer}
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
  .yes{color:#1B7A3A}.no{color:#B3261E}.wait{color:#A86A00}
  .pxrow{display:grid;grid-template-columns:1fr auto;gap:8px;margin-top:10px}
  pre{white-space:pre-wrap;font-size:13px;background:#F6F1FC;border-radius:12px;padding:10px;margin:10px 0 0}
  .top{position:sticky;top:0;z-index:5;background:rgba(246,241,252,.92);backdrop-filter:blur(8px);border-bottom:1px solid #e7dcf5;padding:14px 24px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:12px}
  .brand{display:flex;align-items:center;gap:10px}.brand b{display:block;font-size:17px;font-weight:600}.brand small{display:block;font-size:12px;color:#8a7aa3}
  .logo{width:36px;height:36px;border-radius:10px;display:grid;place-items:center;color:#fff;font-weight:600;background:linear-gradient(120deg,#4B2580 0%,#8E52D6 100%)}
  .tabs{display:flex;gap:4px;background:#fff;border-radius:30px;padding:4px;box-shadow:0 6px 20px -16px rgba(58,28,99,.6);overflow-x:auto;max-width:100%}
  .tab{border:0;background:none;font:inherit;font-size:14px;color:#6b5a84;padding:8px 14px;border-radius:24px;cursor:pointer;white-space:nowrap}
  .tab.on{background:linear-gradient(120deg,#4B2580 0%,#8E52D6 100%);color:#fff}
  .panel{max-width:1100px;margin:0 auto;padding:24px 20px 16px}
  .panel .wrap{padding:0}
  .grid2{display:grid;grid-template-columns:minmax(0,1fr);gap:16px}
  @media(min-width:900px){.grid2{grid-template-columns:minmax(0,1fr) minmax(0,1fr)}}
  .qa{display:grid;gap:10px}
  .qbtn{text-align:left;border:1px solid #e7dcf5;background:#FBF8FE;border-radius:14px;padding:14px 16px;font:inherit;cursor:pointer;color:#24123D}
  .qbtn:hover{border-color:#c9b3ea}.qbtn b{display:block;font-weight:500}.qbtn small{display:block;color:#8a7aa3;font-size:13px;margin-top:2px}
  .grp{font-size:12px;letter-spacing:.06em;text-transform:uppercase;color:#8a7aa3;margin:10px 0 0}
  .linkbox{margin-top:12px;background:#F6F1FC;border-radius:12px;padding:12px;font-size:14px;word-break:break-all}
  .linkbox .acts{display:flex;gap:8px;margin-top:10px;flex-wrap:wrap}
  .wl{display:grid;gap:8px}.wl div{display:grid;grid-template-columns:auto 1fr;gap:2px 10px;border-bottom:1px solid #f3eef9;padding:8px 0;font-size:14px}
  .wl small{grid-column:2;color:#8a7aa3;font-size:12px}
  .stylegrid{display:grid;grid-template-columns:minmax(0,1fr);gap:20px}
  @media(min-width:900px){.stylegrid{grid-template-columns:minmax(0,1fr) 360px}}
  .chip.sw{display:inline-flex;align-items:center;gap:6px}.chip.sw i{width:14px;height:14px;border-radius:50%;border:1px solid #ccc;display:inline-block}
  .chip.sw.on i{border-color:#fff}
  .checks{display:grid;grid-template-columns:1fr 1fr;gap:6px 12px}.checks label{display:flex;align-items:center;gap:8px;margin:0;font-size:14px;color:#24123D}
  .checks input{width:auto}
  .wa-bg{background:#E9DFD5;border-radius:16px;padding:14px}
  .wa-bubble{background:#fff;border-radius:10px;padding:4px;max-width:330px;box-shadow:0 1px 1px rgba(0,0,0,.12);font-family:system-ui,sans-serif}
  .wa-photo{border-radius:8px;overflow:hidden;aspect-ratio:1.91/1;background:#ddd}
  .wa-photo img{width:100%;height:100%;object-fit:cover;display:block}
  .wa-text{padding:8px 8px 2px;font-size:13.5px;line-height:1.45;white-space:pre-wrap;color:#111}
  .wa-foot{padding:0 8px 6px;font-size:12px;color:#8696a0}
  .wa-btn{border-top:1px solid #eee;text-align:center;padding:10px;color:#027EB5;font-size:14px}
  .tab .s{display:none}
  body{padding-bottom:calc(140px + env(safe-area-inset-bottom))}
  @media(max-width:640px){
    .top{padding:10px 12px}
    .brand{display:none}
    .tabs{display:flex;width:100%;overflow-x:auto;scrollbar-width:none;-webkit-overflow-scrolling:touch}
    .tab{padding:9px 12px;font-size:13px;text-align:center;position:relative;flex:none}
    .tbadge{position:static;margin-left:4px;min-width:16px;line-height:16px;font-size:10px}
    .tab .l{display:none}.tab .s{display:inline}
    .panel{padding:12px}
    .card{padding:16px}
    h2{font-size:19px}
  }
  .hello h1{margin:4px 0 2px;font-size:24px;font-weight:500}
  .hcards{display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:14px;margin-top:14px}
  .hcard{display:flex;flex-direction:column;align-items:flex-start;gap:6px;text-align:left;background:#fff;border:1px solid #EDE3F8;border-radius:20px;padding:18px;font:inherit;color:#24123D;cursor:pointer;box-shadow:0 10px 30px -24px rgba(58,28,99,.6);min-height:170px}
  .hcard:hover{border-color:#C9B3EA}
  .hcard b{font-size:18px;font-weight:600}.hcard small{color:#6B5A84;font-size:14px;line-height:1.4}
  .hic{width:42px;height:42px;border-radius:12px;background:#F1E6FD;display:grid;place-items:center;color:#4B2580}
  .hic svg{width:22px;height:22px;fill:none;stroke:currentColor;stroke-width:1.8;stroke-linecap:round;stroke-linejoin:round}
  .hmeta{margin-top:auto;font-size:13px;font-weight:600;color:#4B2580}.hmeta.warn{color:#A86A00}.hmeta.soon{color:#8A7AA3}
  .tbadge[hidden]{display:none !important}
  .tbadge{display:inline-block;min-width:18px;padding:0 5px;margin-left:5px;border-radius:9px;background:#E8A33D;color:#fff;font-size:11px;line-height:18px}
  .toolhead h2{margin:0}.toolhead{margin-bottom:12px}
  .phead{display:flex;flex-wrap:wrap;justify-content:space-between;gap:12px;align-items:flex-start}
  .pstats{display:grid;grid-template-columns:repeat(auto-fit,minmax(130px,1fr));gap:10px;margin:14px 0}
  .pstats div{background:#F8F3FD;border-radius:14px;padding:10px 12px}.pstats span{font-size:12px;color:#6B5A84}.pstats b{display:block;font-size:22px;font-weight:500}
  .pbar{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;padding:10px 0;border-top:1px solid #F1EAF9;border-bottom:1px solid #F1EAF9}
  .pall{display:flex;align-items:center;gap:8px;margin:0;font-size:14px;color:#24123D}.pall input{width:18px;height:18px;accent-color:#4B2580}
  .pacts{display:flex;flex-wrap:wrap;gap:8px}
  .go.small,.btn.small{width:auto;margin:0;min-height:42px;padding:0 16px;font-size:14px}
  .btn.bad{color:#B3261E;border-color:#E7B4AE}
  .prow{display:grid;grid-template-columns:28px 64px minmax(0,1fr) auto;gap:12px;align-items:center;padding:12px 0;border-bottom:1px solid #F3EEF9}
  .prow input{width:18px;height:18px;accent-color:#4B2580}
  .pthumb{width:64px;height:80px;border-radius:10px;border:1px solid #E1D3F4;background:#F3FBF5;display:grid;place-items:center;cursor:pointer;padding:0;overflow:hidden}
  .pthumb img{width:100%;height:100%;object-fit:cover}
  .pmain b{font-weight:600}.pmain small{display:block;color:#6B5A84;font-size:13px;line-height:1.45}
  .pwarn{color:#B3261E;font-size:12px;font-weight:600}
  .pmoney{text-align:right;font-size:13px;color:#6B5A84}.pmoney b{display:block;font-size:16px;color:#24123D}
  .pbadge{display:inline-block;margin-top:4px;padding:3px 9px;border-radius:20px;font-size:12px;font-weight:600}
  .pb-waiting{background:#FDF0C9;color:#7A5300}.pb-p100,.pb-full{background:#E3F4E8;color:#1B5E2F}.pb-fake{background:#FCE8E6;color:#9B2C1F}
  .pmodal{position:fixed;inset:0;z-index:50;background:rgba(20,10,35,.7);display:grid;place-items:center;padding:16px}
  .pmodal[hidden]{display:none}
  .pmbox{position:relative;max-width:min(520px,100%);max-height:90vh}.pmbox img{max-width:100%;max-height:86vh;border-radius:12px;display:block;background:#fff}
  .pmx{position:absolute;top:-14px;right:-14px;width:36px;height:36px;border-radius:50%;border:0;background:#fff;font-size:22px;cursor:pointer}
  .soonbox{max-width:720px}
  @media(max-width:640px){.prow{grid-template-columns:24px 64px minmax(0,1fr);background:#FBF8FE;border:1px solid #EFE7F8;border-radius:16px;padding:12px;margin-bottom:10px;align-items:start}.pmoney{grid-column:1/-1;display:flex;justify-content:space-between;align-items:baseline;gap:8px;text-align:left;border-top:1px solid #EFE7F8;padding-top:8px}.pmoney b{display:inline}.hcards{grid-template-columns:1fr 1fr}.hcard{min-height:0;padding:14px}.hcard small{display:none}}
  .vtools{display:flex;flex-wrap:wrap;gap:10px;align-items:center;justify-content:space-between;margin-bottom:8px}
  .vwrap{overflow-x:auto;border:1px solid #F1EAF9;border-radius:14px}
  .vt{width:100%;border-collapse:collapse;font-size:14px;min-width:820px}
  .vt th{position:sticky;top:0;background:#FBF8FE;text-align:right;font-weight:600;font-size:12px;letter-spacing:.03em;color:#6B5A84;padding:10px;cursor:pointer;white-space:nowrap;border-bottom:1px solid #EFE7F8}
  .vt th:first-child,.vt td:first-child{text-align:left}
  .vt th.on{color:#4B2580}.vt th.on::after{content:" ▾"}.vt th.on.asc::after{content:" ▴"}
  .vt td{padding:10px;text-align:right;border-bottom:1px solid #F6F1FB;white-space:nowrap}
  .vt tbody tr{cursor:pointer}.vt tbody tr:hover{background:#FBF8FE}.vt tr.sel{background:#F3EAFD}
  .vt td.best{font-weight:700;color:#1B7A3A}
  .vt a{color:#4B2580;font-weight:600}
  .vday{margin-top:14px;padding:14px;border-radius:14px;background:#F8F3FD}
  .vday h3{margin:0 0 10px;font-size:16px;font-weight:600}
  .vgrid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:14px}
  .vgrid ul{list-style:none;margin:0;padding:0}.vgrid li{display:flex;justify-content:space-between;gap:10px;padding:6px 0;border-bottom:1px solid #EFE7F8;font-size:14px}
  .adate{position:relative;display:inline-flex;align-items:center;gap:6px}
  .adate input{border:0;padding:0;font:inherit;font-size:13px;background:none;color:#4B2580;width:auto}
  .acard{border:1px solid #EFE7F8;border-radius:16px;padding:14px;margin-bottom:10px;background:#fff}
  .acard .atop{display:flex;justify-content:space-between;gap:10px;align-items:flex-start}
  .acard b{font-weight:600}.acard small{display:block;color:#6B5A84;font-size:13px;line-height:1.45}
  .acard .aitems{margin:8px 0;font-size:14px;line-height:1.45}
  .acard .atotal{font-size:16px;font-weight:600;white-space:nowrap}
  .aacts{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
  .aacts a,.aacts button{display:inline-flex;align-items:center;justify-content:center;gap:6px;min-height:42px;padding:0 14px;border-radius:30px;font:inherit;font-size:14px;text-decoration:none;cursor:pointer;border:1px solid #DCCBF2;background:#fff;color:#4B2580}
  .aacts .wa{background:#1FA855;border-color:#1FA855;color:#fff}
  .aacts .off{opacity:.5;pointer-events:none}
  html,body{max-width:100%;overflow-x:hidden}
  .panel{overflow-x:clip}
  pre{white-space:pre-wrap;word-break:break-word;max-width:100%}
  @keyframes swl{from{opacity:0}to{opacity:1}}
  @keyframes swr{from{opacity:0}to{opacity:1}}
  .panel.swl{animation:swl .22s ease-out}.panel.swr{animation:swr .22s ease-out}
  @media (prefers-reduced-motion: reduce){.panel.swl,.panel.swr{animation:none}}
  .waalert{margin:12px auto 0;max-width:1100px;padding:14px 16px;border-radius:16px;background:#FDECEA;border:1px solid #F3B8B2;color:#8C1D18;font-size:14px;line-height:1.45}
  .waalert b{display:block;font-size:15px;margin-bottom:2px}
  .dot{width:9px;height:9px;border-radius:50%;margin-top:6px}.dot.ok{background:#1B7A3A}.dot.bad{background:#B3261E}
</style>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Jost:wght@400;500;600&display=swap" rel="stylesheet">
<header class="top">
  <div class="brand"><span class="logo">O</span><div><b>Oscello Helper</b><small>Store back office · oscello.com</small></div></div>
  <nav class="tabs" role="tablist">
    <button type="button" class="tab" data-tab="home">Home</button>
    <button type="button" class="tab" data-tab="payments">Payments<span class="tbadge" id="paybadge" hidden></span></button>
    <button type="button" class="tab" data-tab="abandoned">Checkouts</button>
    <button type="button" class="tab" data-tab="vouchers">Vouchers</button>
    <button type="button" class="tab" data-tab="visitors">Visitors</button>
    <button type="button" class="tab" data-tab="tools">Tools</button>
  </nav>
</header>

<div id="waalert" class="waalert" role="alert" hidden></div>
<section class="panel" data-panel="home">
  <div class="hello"><h1>Assalam o Alaikum, Usama</h1><p class="note">What do you want to do today?</p></div>
  <div class="hcards">
    <button type="button" class="hcard" data-go="payments">
      <span class="hic"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="6" width="18" height="13" rx="2.5"/><path d="M3 10h18M7 15h3"/></svg></span>
      <b>Payments</b><small>Rs 100 screenshots from customers. Check and confirm.</small>
      <span class="hmeta" id="h-pay">Loading…</span>
    </button>
    <button type="button" class="hcard" data-go="abandoned">
      <span class="hic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 4h2l2.4 11.2a1 1 0 0 0 1 .8h8.9a1 1 0 0 0 1-.8L20 8H6.2"/><circle cx="9" cy="20" r="1.3"/><circle cx="17" cy="20" r="1.3"/></svg></span>
      <b>Left at checkout</b><small>People who started checkout but did not order. Message them on WhatsApp.</small>
      <span class="hmeta" id="h-ab">Today</span>
    </button>
    <button type="button" class="hcard" data-go="vouchers">
      <span class="hic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8a2 2 0 0 0 0 4v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4a2 2 0 0 0 0-4V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2z"/><path d="M10 9l4 6M10 15h.01M14 9h.01"/></svg></span>
      <b>Vouchers</b><small>Discount code and picture for a customer, sent on WhatsApp.</small>
      <span class="hmeta">Make a voucher</span>
    </button>
    <button type="button" class="hcard" data-go="visitors">
      <span class="hic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 19V9M10 19V5M16 19v-7M22 19H2"/></svg></span>
      <b>Visitors</b><small>Daily visitors, carts, checkouts, orders and cities, with recordings.</small>
      <span class="hmeta">See every day</span>
    </button>
    <button type="button" class="hcard" data-go="tools">
      <span class="hic"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L4 17l3 3 5.3-5.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/></svg></span>
      <b>Tools</b><small>Testing: WhatsApp message, tracking links, PostEx check, app status.</small>
      <span class="hmeta" id="h-tools">For testing</span>
    </button>
  </div>
</section>

<section class="panel" data-panel="payments" hidden>
  <div class="card">
    <div class="phead">
      <div><h2>Payments</h2><p class="note" style="margin:-6px 0 0">Screenshots customers uploaded on their tracking page.</p></div>
      <div class="chips" id="pfilter">
        <button type="button" class="chip on" data-v="waiting">Waiting</button>
        <button type="button" class="chip" data-v="today">Today</button>
        <button type="button" class="chip" data-v="yesterday">Yesterday</button>
        <button type="button" class="chip" data-v="all">All</button>
      </div>
    </div>
    <div class="pstats" id="pstats"></div>
    <div class="pbar">
      <label class="pall"><input type="checkbox" id="pselall"> Select all waiting</label>
      <span class="note" id="psel">0 selected</span>
      <div class="pacts">
        <button type="button" class="go small" id="pa100">Rs 100 received</button>
        <button type="button" class="btn small" id="pafull">Full amount paid</button>
        <button type="button" class="btn small bad" id="pafake">Reject (fake)</button>
        <button type="button" class="btn small bad" id="padel">Delete</button>
      </div>
    </div>
    <p class="hint" id="pmsg" hidden></p>
    <div id="plist" class="empty">Loading…</div>
    <p class="note" style="margin-top:12px">“Rs 100 received” takes Rs 100 off the order in Shopify (a discount named “Rs 100 advance paid”) and adds a note, so the courier collects Rs 100 less. “Full amount paid” marks the order paid (courier collects Rs 0). Both move the customer's tracking page to Confirmed.</p>
  </div>
  <div class="pmodal" id="pmodal" hidden><div class="pmbox"><button type="button" class="pmx" id="pmx" aria-label="Close">×</button><img id="pmimg" alt="Payment screenshot"></div></div>
</section>

<section class="panel" data-panel="vouchers" hidden>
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
          <button class="btn wa" id="wasend" type="button">Send picture on WhatsApp</button>
          <p class="hint" id="wasendmsg" hidden></p>
          <a class="btn" id="wa" target="_blank" rel="noopener">Open chat (text only)</a>
          <p class="note">Send picture goes from the official Oscello WhatsApp number with the message and code. WhatsApp allows it when the customer has messaged you in the last 24 hours (for example, they sent their unboxing video).</p>
        </div>
      </div>
    </div>
    <div class="card"><h2>Recent vouchers</h2><div id="list" class="empty">Loading…</div></div>
  </div>
</div>
</section>

<section class="panel" data-panel="abandoned" hidden>
  <div class="card">
    <div class="phead">
      <div><h2>Left at checkout</h2><p class="note" style="margin:-6px 0 0">Started checkout, did not order. Check the details, then remind them on WhatsApp.</p></div>
      <div class="chips" id="adays">
        <button type="button" class="chip on" data-v="0">Today</button>
        <button type="button" class="chip" data-v="1">Yesterday</button>
        <label class="chip adate">Pick a day <input type="date" id="adate"></label>
      </div>
    </div>
    <div class="pstats" id="astats"></div>
    <div id="alist" class="empty">Loading…</div>
    <p class="note" style="margin-top:12px">The WhatsApp message includes a link that brings back their exact checkout, so they can finish in one tap. Recordings opens Clarity: filter by Visited URL “checkouts” and the time shown here.</p>
  </div>
</section>

<section class="panel" data-panel="visitors" hidden>
  <div class="card">
    <div class="phead">
      <div><h2>Visitors</h2><p class="note" style="margin:-6px 0 0">Every day on the website: visitors, carts, checkouts, orders, and what Clarity saw.</p></div>
      <div class="chips" id="vrange">
        <button type="button" class="chip on" data-v="7">7 days</button>
        <button type="button" class="chip" data-v="30">30 days</button>
        <button type="button" class="chip" data-v="60">60 days</button>
      </div>
    </div>
    <div class="pstats" id="vbest"></div>
    <div class="vtools">
      <span class="note">Tap a column name to sort. Tap a day for cities and problem pages.</span>
      <div class="pacts"><button type="button" class="btn small" id="vcsv">Download Excel (CSV)</button><button type="button" class="btn small" id="vnow">Get Clarity now</button></div>
    </div>
    <p class="hint" id="vmsg" hidden></p>
    <div class="vwrap"><table class="vt" id="vtable"><thead><tr>
      <th data-k="day">Day</th><th data-k="visitors">Visitors</th><th data-k="carts">Added to cart</th><th data-k="checkouts">Checkout</th><th data-k="orders">Orders</th><th data-k="conv">Orders %</th>
      <th data-k="scroll">Scroll</th><th data-k="rage">Rage clicks</th><th data-k="quickback">Left quickly</th><th>Recordings</th>
    </tr></thead><tbody id="vbody"><tr><td colspan="10" class="empty">Loading…</td></tr></tbody></table></div>
    <div id="vday" class="vday" hidden></div>
    <p class="note" style="margin-top:12px">Visitors, carts, checkouts and orders come live from Shopify (sessions). Clarity numbers are saved every night at 11 PM for that day; Clarity keeps recordings for 30 days.</p>
  </div>
</section>

<section class="panel" data-panel="tools" hidden>
  <div class="toolhead"><h2>Tools</h2><p class="note">For testing and checking. Day-to-day work is on Home.</p></div>
  <div class="card" style="margin-bottom:16px"><h2>App status</h2><p class="note" style="margin:-6px 0 12px">What runs by itself when orders come in.</p><div class="stat" id="stat">Checking…</div></div>
</section>
<section class="panel" data-panel="tools" hidden>
  <div class="grid2">
    <div class="card"><h2>Send a test message</h2>
      <p class="note" style="margin:-6px 0 4px">Sends the real order message (photo, details, Track your order button) for any order, to the number you write. The customer gets nothing.</p>
      <label for="wan">Order number</label><input id="wan" inputmode="numeric" placeholder="e.g. 8479">
      <label for="wato">Send to</label><input id="wato" inputmode="tel" placeholder="03xx xxxxxxx">
      <button type="button" class="go" id="wabtn">Send test message</button>
      <pre id="waout" hidden></pre>
    </div>
    <div class="card" id="stylecard" style="grid-column:1/-1;order:3"><h2>Message style</h2>
      <p class="note" style="margin:-6px 0 4px">Changes here apply to every message from now on. The fixed words of the message are edited in WhatsApp Manager.</p>
      <div class="stylegrid">
        <div>
          <label>Product photo</label>
          <div class="chips" id="st-frame"><button type="button" class="chip" data-v="1">Whole photo in a frame</button><button type="button" class="chip" data-v="0">Fill (WhatsApp may crop)</button></div>
          <div id="st-colorbox">
            <label>Frame colour</label>
            <div class="chips" id="st-color">
              <button type="button" class="chip sw" data-v="EFE3FC"><i style="background:#EFE3FC"></i>Lavender</button>
              <button type="button" class="chip sw" data-v="FFFFFF"><i style="background:#FFFFFF"></i>White</button>
              <button type="button" class="chip sw" data-v="111111"><i style="background:#111111"></i>Black</button>
              <button type="button" class="chip sw" data-v="4B2580"><i style="background:#4B2580"></i>Purple</button>
              <button type="button" class="chip sw" data-v="F5F0E8"><i style="background:#F5F0E8"></i>Cream</button>
            </div>
            <div class="pxrow" style="grid-template-columns:auto 1fr"><input type="color" id="st-pick" value="#EFE3FC" style="width:48px;height:42px;padding:2px"><input id="st-hex" maxlength="7" placeholder="#EFE3FC"></div>
          </div>
          <label>Bold in the message</label>
          <div class="checks" id="st-bold">
            <label><input type="checkbox" data-k="name"> Customer name</label>
            <label><input type="checkbox" data-k="order"> Order number</label>
            <label><input type="checkbox" data-k="items"> Items</label>
            <label><input type="checkbox" data-k="total"> Total</label>
            <label><input type="checkbox" data-k="address"> Address</label>
          </div>
          <button type="button" class="go" id="st-save">Save style</button>
          <p class="hint" id="st-msg" hidden></p>
        </div>
        <div>
          <label>Preview</label>
          <div class="wa-bg"><div class="wa-bubble">
            <div class="wa-photo" id="pv-photo"><img id="pv-img" alt=""></div>
            <div class="wa-text" id="pv-text"></div>
            <div class="wa-foot">Team Oscello</div>
            <div class="wa-btn">↗ Track your order</div>
          </div></div>
        </div>
      </div>
    </div>
    <div class="card"><h2>Last messages</h2>
      <p class="note" style="margin:-6px 0 10px">Every new order gets the <b>order_tracking_link</b> message from the official WhatsApp API.</p>
      <p id="wahooks" class="note" style="margin:0 0 6px"></p>
      <p class="note" style="margin:0 0 10px"><button type="button" class="go small" id="wasub">Connect delivery reports</button> <span id="wasubmsg"></span></p>
      <div id="walog" class="empty">Loading…</div>
    </div>
  </div>
</section>

<section class="panel" data-panel="tools" hidden>
  <div class="grid2">
    <div class="card"><h2>Customer tracking link</h2>
      <p class="note" style="margin:-6px 0 4px">The private page of one order: status, address, courier and history.</p>
      <label for="tln">Order number</label>
      <div class="pxrow"><input id="tln" inputmode="numeric" placeholder="e.g. 8479"><button type="button" class="chip" id="tlbtn">Get link</button></div>
      <div id="tlout" class="linkbox" hidden></div>
    </div>
    <div class="card"><h2>PostEx parcel check</h2>
      <p class="note" style="margin:-6px 0 4px">Asks PostEx directly for a parcel's status and history.</p>
      <label for="cn">PostEx tracking number</label>
      <div class="pxrow"><input id="cn" inputmode="numeric" placeholder="e.g. 27476410002032"><button type="button" class="chip" id="pxbtn">Check</button></div>
      <pre id="pxout" hidden></pre>
    </div>
  </div>
</section>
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
  // Database times are UTC; show them in Pakistan time, e.g. 27 Dec, 3:16 AM.
  function pkTime(s) {
    if (!s) return '';
    var d = new Date(String(s).replace(' ', 'T') + (/[zZ]|[+-]\\d\\d:?\\d\\d$/.test(s) ? '' : 'Z'));
    if (isNaN(d)) return s;
    return d.toLocaleString('en-GB', { timeZone: 'Asia/Karachi', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', hour12: true }).replace(' am', ' AM').replace(' pm', ' PM');
  }
  // 923001234567 -> 0300 1234567
  function phoneFmt(p) {
    p = String(p || '');
    if (/^92\\d{10}$/.test(p)) return '0' + p.slice(2, 5) + ' ' + p.slice(5);
    return p;
  }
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
    var on = function (t) { return j.webhooks.indexOf(t) > -1; };
    document.getElementById('stat').innerHTML = (allOn ? '' : '<button type="button" class="go" id="whbtn" style="margin:0 0 6px">Turn on order updates</button>') +
      (j.errors && j.errors.length ? '<pre>' + esc(j.errors.join('\\n')) + '</pre>' : '') +
      '<p class="grp">Orders</p>' +
      row('New order → tracking page', on('ORDERS_CREATE'), on('ORDERS_CREATE') ? 'On' : 'Off') +
      row('Fulfilled → Dispatched', on('FULFILLMENTS_CREATE'), on('FULFILLMENTS_CREATE') ? 'On' : 'Off') +
      row('Cancelled → Cancelled', on('ORDERS_CANCELLED'), on('ORDERS_CANCELLED') ? 'On' : 'Off') +
      '<p class="grp">WhatsApp</p>' +
      row('Connected to WhatsApp API', !!(j.wa && j.wa.ready), j.wa && j.wa.ready ? 'Ready' : (j.wa && j.wa.missing ? 'Needs ' + j.wa.missing : 'Off')) +
      (j.wa && j.wa.auto ? row('Auto message on new orders', true, 'On') : '<div><span>Auto message on new orders</span><b class="wait">Paused (test only)</b></div>') +
      '<p class="grp">Couriers</p>' +
      row('PostEx live status', j.postex !== false, j.postex !== false ? 'Connected' : 'Token missing') +
      row('Daraz DEX updates', true, 'Through Shopify');
    var al = document.getElementById('waalert');
    if (al) {
      var a = j.wa && j.wa.alert;
      if (a) { al.innerHTML = '<b>WhatsApp messages are failing</b>' + esc(a.info) + ' <small>(since ' + esc(pkTime(a.at)) + '. This goes away by itself once a message is delivered again.)</small>'; al.hidden = false; }
      else { al.hidden = true; }
    }
    var hk = document.getElementById('wahooks');
    if (hk && j.wa) {
      var rp = j.wa.reports || {}, hs = j.wa.hooks || [];
      var miss = [!rp.secret && 'WA_APP_SECRET', !rp.token && 'WA_VERIFY_TOKEN'].filter(Boolean);
      hk.textContent = 'Delivery reports from Meta: ' + (miss.length ? 'missing ' + miss.join(' and ') + ' in Cloudflare. ' : '') +
        (hs.length ? hs.map(function (h) { return pkTime(h.at) + ' · ' + h.what; }).join(' | ') : 'nothing received from Meta yet.');
    }
    var log = document.getElementById('walog'), last = (j.wa && j.wa.last) || [];
    if (!last.length) { log.textContent = 'No messages sent yet.'; }
    else {
      log.className = 'wl';
      log.innerHTML = last.map(function (m) { return '<div><span class="dot ' + (m.ok ? 'ok' : 'bad') + '"></span><span><b>' + esc(m.order_name || '') + '</b> · ' + esc(phoneFmt(m.phone)) + '</span><small>' + esc(pkTime(m.sent_at)) + ' · ' + esc(m.info || (m.ok ? 'Sent' : 'Not sent')) + '</small></div>'; }).join('');
    }
    var wb = document.getElementById('whbtn');
    if (wb) wb.addEventListener('click', function () {
      wb.disabled = true; wb.textContent = 'Turning on…';
      api('/api/webhooks', { method: 'POST' }).then(showStatus).catch(function (e2) { wb.disabled = false; wb.textContent = 'Turn on order updates'; alert(e2.message); });
    });
  }
  api('/api/status').then(showStatus).catch(function (e2) { document.getElementById('stat').textContent = e2.message; });
  (function () {
    var b = document.getElementById('wasub'), m = document.getElementById('wasubmsg');
    if (!b) return;
    function show(j) { m.textContent = j.error ? j.error : ((j.done && j.done !== 'ok' ? 'Not done: ' + j.done + '. ' : (j.done === 'ok' ? 'Done. ' : '')) + 'Apps getting WhatsApp updates: ' + (j.apps.length ? j.apps.join(', ') : 'none')); }
    api('/api/wa-subscribe').then(show).catch(function (e) { m.textContent = e.message; });
    b.onclick = function () { b.disabled = true; m.textContent = 'Connecting…';
      api('/api/wa-subscribe', { method: 'POST' }).then(show).catch(function (e) { m.textContent = e.message; }).then(function () { b.disabled = false; }); };
  })();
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
      api('/api/status').then(showStatus).catch(function () {});
    }).catch(function (e2) { out.textContent = e2.message; });
  });
  // ---- Payments
  var PF = 'waiting', PROWS = [], PSEL = {};
  function pkDay(offset) { var d = new Date(Date.now() + 5 * 3600000 - (offset || 0) * 86400000); return d.toISOString().slice(0, 10); }
  function rs(n) { return n == null ? '–' : 'Rs ' + Number(n).toLocaleString('en-US'); }
  var PLABEL = { waiting: 'Waiting for you', p100: 'Confirmed · Rs 100 received', full: 'Confirmed · Paid in full', fake: 'Rejected · fake' };
  function loadPay() {
    var q = PF === 'waiting' ? '?status=waiting' : PF === 'today' ? '?day=' + pkDay(0) : PF === 'yesterday' ? '?day=' + pkDay(1) : '';
    var list = document.getElementById('plist');
    list.className = 'empty'; list.textContent = 'Loading…';
    api('/api/payments' + q).then(function (j) {
      PROWS = j.rows || []; PSEL = {};
      var b = document.getElementById('paybadge'); b.hidden = !j.waiting; b.textContent = j.waiting || '';
      var hp = document.getElementById('h-pay'); hp.textContent = j.waiting ? j.waiting + ' waiting for you' : 'All checked'; hp.className = 'hmeta' + (j.waiting ? ' warn' : '');
      var conf = PROWS.filter(function (r) { return r.status === 'p100' || r.status === 'full'; });
      var adv = PROWS.reduce(function (s, r) { return s + (r.status === 'p100' ? 100 : r.status === 'full' ? (r.total || 0) : 0); }, 0);
      document.getElementById('pstats').innerHTML =
        '<div><span>Showing</span><b>' + PROWS.length + '</b></div>' +
        '<div><span>Waiting</span><b style="color:#A86A00">' + PROWS.filter(function (r) { return r.status === 'waiting'; }).length + '</b></div>' +
        '<div><span>Confirmed</span><b style="color:#1B7A3A">' + conf.length + '</b></div>' +
        '<div><span>Advance received</span><b>' + rs(adv) + '</b></div>';
      renderPay();
    }).catch(function (e) { list.textContent = e.message; });
  }
  function renderPay() {
    var list = document.getElementById('plist');
    if (!PROWS.length) { list.className = 'empty'; list.textContent = PF === 'waiting' ? 'Nothing waiting. All screenshots are checked.' : 'No screenshots here yet.'; updSel(); return; }
    list.className = '';
    list.innerHTML = PROWS.map(function (r) {
      return '<div class="prow">' +
        '<input type="checkbox" data-id="' + r.id + '"' + (PSEL[r.id] ? ' checked' : '') + ' aria-label="Select ' + esc(r.order) + '">' +
        '<button type="button" class="pthumb" data-img="' + r.id + '" aria-label="Open screenshot"><svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="#2F7A4A" stroke-width="1.8" stroke-linecap="round" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h3"/></svg></button>' +
        '<div class="pmain"><b>' + esc(r.order) + '</b> · ' + esc(r.name || '') + (r.city ? ', ' + esc(r.city) : '') +
          '<small>' + esc(pkTime(r.at)) + ' · Customer says: <b>' + (r.kind === 'full' ? 'Full amount' : 'Rs 100') + '</b>' + (r.note ? ' · ' + esc(r.note) : '') + (r.uploads > 1 ? ' · uploaded ' + r.uploads + ' times' : '') + '</small>' +
          (r.sameAs && r.sameAs.length ? '<span class="pwarn">Same screenshot as ' + esc(r.sameAs.join(', ')) + '</span><br>' : '') +
          '<span class="pbadge pb-' + r.status + '">' + PLABEL[r.status] + '</span></div>' +
        '<div class="pmoney">Total ' + rs(r.total) + '<b>' + rs(r.due) + '</b>on delivery</div>' +
      '</div>';
    }).join('');
    updSel();
  }
  function updSel() {
    var n = Object.keys(PSEL).length;
    document.getElementById('psel').textContent = n + ' selected';
    ['pa100', 'pafull', 'pafake'].forEach(function (id) { document.getElementById(id).disabled = !n; });
    var w = PROWS.filter(function (r) { return r.status === 'waiting'; });
    document.getElementById('pselall').checked = w.length > 0 && w.every(function (r) { return PSEL[r.id]; });
  }
  document.getElementById('plist').addEventListener('change', function (e) {
    var id = e.target.dataset && e.target.dataset.id; if (!id) return;
    if (e.target.checked) PSEL[id] = true; else delete PSEL[id];
    updSel();
  });
  document.getElementById('pselall').addEventListener('change', function (e) {
    PSEL = {};
    if (e.target.checked) PROWS.forEach(function (r) { if (r.status === 'waiting') PSEL[r.id] = true; });
    renderPay();
  });
  document.getElementById('plist').addEventListener('click', function (e) {
    var b = e.target.closest('[data-img]'); if (!b) return;
    var m = document.getElementById('pmodal'), img = document.getElementById('pmimg');
    img.removeAttribute('src'); m.hidden = false;
    api('/api/payments/image?id=' + b.dataset.img).then(function (j) { img.src = j.image; }).catch(function (e2) { m.hidden = true; var msg = document.getElementById('pmsg'); msg.hidden = false; msg.className = 'hint bad'; msg.textContent = e2.message; });
  });
  document.getElementById('pmx').addEventListener('click', function () { document.getElementById('pmodal').hidden = true; });
  document.getElementById('pmodal').addEventListener('click', function (e) { if (e.target.id === 'pmodal') e.target.hidden = true; });
  function applyPay(action, label) {
    var ids = Object.keys(PSEL).map(Number); if (!ids.length) return;
    var msg = document.getElementById('pmsg');
    // pop-up confirms can be blocked inside Shopify admin, so risky actions ask for a second tap
    var btn = document.getElementById(action === 'full' ? 'pafull' : action === 'fake' ? 'pafake' : action === 'delete' ? 'padel' : 'pa100');
    if ((action === 'full' || action === 'fake' || action === 'delete') && btn.dataset.armed !== '1') {
      btn.dataset.armed = '1'; btn.dataset.text = btn.textContent;
      btn.textContent = action === 'full' ? 'Tap again: paid in full (' + ids.length + ')' : action === 'delete' ? 'Tap again: delete (' + ids.length + ')' : 'Tap again: reject (' + ids.length + ')';
      setTimeout(function () { btn.dataset.armed = ''; btn.textContent = btn.dataset.text; }, 4000);
      return;
    }
    if (btn.dataset.armed === '1') { btn.dataset.armed = ''; btn.textContent = btn.dataset.text; }
    msg.hidden = false; msg.className = 'hint'; msg.textContent = label + '…';
    api('/api/payments/apply', { method: 'POST', body: JSON.stringify({ ids: ids, action: action }) }).then(function (j) {
      var bad = (j.results || []).filter(function (r) { return !r.ok; });
      msg.className = 'hint' + (bad.length ? ' bad' : '');
      PSEL = {}; msg.textContent = bad.length ? (ids.length - bad.length) + ' done, ' + bad.length + ' not done: ' + bad.map(function (r) { return r.error; }).join('; ') : 'Done for ' + ids.length + ' order(s).';
      var warns = (j.results || []).filter(function (r) { return r.ok && r.warn; }).map(function (r) { return r.warn; });
      if (warns.length) msg.textContent += ' ' + warns[0];
      loadPay();
    }).catch(function (e2) { msg.className = 'hint bad'; msg.textContent = e2.message; });
  }
  document.getElementById('pa100').addEventListener('click', function () { applyPay('p100', 'Recording Rs 100'); });
  document.getElementById('pafull').addEventListener('click', function () { applyPay('full', 'Marking paid'); });
  document.getElementById('pafake').addEventListener('click', function () { applyPay('fake', 'Rejecting'); });
  document.getElementById('padel').addEventListener('click', function () { applyPay('delete', 'Deleting'); });
  document.getElementById('pfilter').addEventListener('click', function (e) {
    var b = e.target.closest('.chip'); if (!b) return;
    PF = b.dataset.v;
    this.querySelectorAll('.chip').forEach(function (c) { c.classList.toggle('on', c === b); });
    loadPay();
  });
  loadPay();
  // ---- Visitors
  var VD = [], VKEY = 'day', VASC = false, VPROJ = '', VRANGE = 7, VLOADED = false;
  function vrow(d) {
    var c = d.clarity || {};
    return { day: d.day, visitors: d.visitors, carts: d.carts, checkouts: d.checkouts, orders: d.orders,
      conv: d.visitors ? Math.round(d.orders / d.visitors * 1000) / 10 : 0,
      scroll: c.scroll == null ? null : Math.round(c.scroll), rage: c.rage == null ? null : c.rage, quickback: c.quickback == null ? null : c.quickback };
  }
  function dayName(s) { var d = new Date(s + 'T12:00:00Z'); return d.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }); }
  function recLink(day) { return clarityRec(VPROJ, day); }
  function clarityRec(proj, day) {
    if (!proj) return '';
    var u = 'https://clarity.microsoft.com/projects/view/' + proj + '/impressions';
    if (day === pkDay(0)) return u + '?date=Today';
    if (day === pkDay(1)) return u + '?date=Yesterday';
    // older days: open the shortest Clarity range that still contains that day
    for (var k = 2; k <= 30; k++) if (day === pkDay(k)) {
      var span = k <= 2 ? 'Last 3 days' : k <= 6 ? 'Last 7 days' : 'Last 30 days';
      return u + '?date=' + encodeURIComponent(span);
    }
    return u;
  }
  function loadVis() {
    var body = document.getElementById('vbody');
    body.innerHTML = '<tr><td colspan="10" class="empty">Loading…</td></tr>';
    api('/api/visitors?days=' + VRANGE).then(function (j) {
      VLOADED = true; VPROJ = j.project || ''; VD = (j.days || []).map(vrow);
      var m = document.getElementById('vmsg');
      if (!j.clarityReady) { m.hidden = false; m.className = 'hint'; m.textContent = 'Clarity columns fill in once CLARITY_TOKEN is added in Cloudflare.'; } else m.hidden = true;
      renderVis();
    }).catch(function (e) {
      var t = /read_reports|access|scope/i.test(e.message) ? 'The app needs the read_reports permission (new version + reauth).' : e.message;
      body.innerHTML = '<tr><td colspan="10" class="empty">' + esc(t) + '</td></tr>';
    });
  }
  function renderVis() {
    var best = {};
    ['visitors', 'carts', 'checkouts', 'orders'].forEach(function (k) { VD.forEach(function (r) { if (!best[k] || r[k] > best[k][k]) best[k] = r; }); });
    var lab = { visitors: 'Most visitors', carts: 'Most added to cart', checkouts: 'Most checkouts', orders: 'Most orders' };
    document.getElementById('vbest').innerHTML = Object.keys(lab).map(function (k) {
      var r = best[k]; return '<div><span>' + lab[k] + '</span><b>' + (r ? r[k] : '–') + '</b><small class="note">' + (r ? dayName(r.day) : '') + '</small></div>';
    }).join('');
    var rows = VD.slice().sort(function (a, b) {
      var x = a[VKEY], y = b[VKEY]; if (x == null) x = -1; if (y == null) y = -1;
      return (x < y ? -1 : x > y ? 1 : 0) * (VASC ? 1 : -1);
    });
    document.querySelectorAll('#vtable th[data-k]').forEach(function (th) { th.classList.toggle('on', th.dataset.k === VKEY); th.classList.toggle('asc', th.dataset.k === VKEY && VASC); });
    document.getElementById('vbody').innerHTML = rows.length ? rows.map(function (r) {
      var cell = function (k, v) { return '<td' + (best[k] && best[k].day === r.day && v ? ' class="best"' : '') + '>' + (v == null ? '–' : v) + '</td>'; };
      return '<tr data-day="' + r.day + '"><td>' + dayName(r.day) + '</td>' + cell('visitors', r.visitors) + cell('carts', r.carts) + cell('checkouts', r.checkouts) + cell('orders', r.orders) +
        '<td>' + r.conv + '%</td><td>' + (r.scroll == null ? '–' : r.scroll + '%') + '</td><td>' + (r.rage == null ? '–' : r.rage) + '</td><td>' + (r.quickback == null ? '–' : r.quickback) + '</td>' +
        '<td>' + (recLink(r.day) ? '<a href="' + recLink(r.day) + '" target="_blank" rel="noopener">Open</a>' : '–') + '</td></tr>';
    }).join('') : '<tr><td colspan="10" class="empty">No visits in these days.</td></tr>';
  }
  document.getElementById('vtable').addEventListener('click', function (e) {
    var th = e.target.closest('th[data-k]');
    if (th) { if (VKEY === th.dataset.k) VASC = !VASC; else { VKEY = th.dataset.k; VASC = false; } renderVis(); return; }
    if (e.target.closest('a')) return;
    var tr = e.target.closest('tr[data-day]'); if (!tr) return;
    document.querySelectorAll('#vbody tr').forEach(function (x) { x.classList.toggle('sel', x === tr); });
    var box = document.getElementById('vday'); box.hidden = false; box.innerHTML = '<p class="note">Loading ' + dayName(tr.dataset.day) + '…</p>';
    api('/api/visitors/day?d=' + tr.dataset.day).then(function (j) {
      var c = j.clarity, link = recLink(j.day);
      box.innerHTML = '<h3>' + dayName(j.day) + '</h3><div class="vgrid">' +
        '<div><p class="grp">Top cities</p><ul>' + (j.cities.length ? j.cities.map(function (x) { return '<li><span>' + esc(x.city) + '</span><b>' + x.sessions + '</b></li>'; }).join('') : '<li>No data</li>') + '</ul></div>' +
        '<div><p class="grp">Clarity</p>' + (c ? '<ul><li><span>Clarity sessions</span><b>' + (c.sessions == null ? '–' : c.sessions) + '</b></li><li><span>Average scroll</span><b>' + (c.scroll == null ? '–' : Math.round(c.scroll) + '%') + '</b></li><li><span>Rage clicks</span><b>' + (c.rage == null ? '–' : c.rage) + '</b></li><li><span>Dead clicks</span><b>' + (c.dead == null ? '–' : c.dead) + '</b></li><li><span>Left quickly</span><b>' + (c.quickback == null ? '–' : c.quickback) + '</b></li><li><span>Active time (s)</span><b>' + (c.activeTime == null ? '–' : Math.round(c.activeTime)) + '</b></li></ul>' : '<p class="note">Not saved for this day.</p>') + '</div>' +
        '<div><p class="grp">Pages with most problems</p><ul>' + (j.pages && j.pages.length ? j.pages.map(function (p) { return '<li><span>' + esc(p.path) + '</span><b>' + p.trouble + '</b></li>'; }).join('') : '<li>No data</li>') + '</ul>' +
        (link ? '<p style="margin-top:10px"><a class="chip" href="' + link + '" target="_blank" rel="noopener">Open recordings</a></p><p class="note">In Clarity, set the date at the top to this day.</p>' : '') + '</div></div>';
    }).catch(function (e2) { box.innerHTML = '<p class="hint bad">' + esc(e2.message) + '</p>'; });
  });
  document.getElementById('vrange').addEventListener('click', function (e) {
    var b = e.target.closest('.chip'); if (!b) return;
    VRANGE = Number(b.dataset.v); this.querySelectorAll('.chip').forEach(function (c) { c.classList.toggle('on', c === b); });
    document.getElementById('vday').hidden = true; loadVis();
  });
  document.getElementById('vcsv').addEventListener('click', function () {
    var lines = [['Day', 'Visitors', 'Added to cart', 'Checkout', 'Orders', 'Orders %', 'Scroll %', 'Rage clicks', 'Left quickly'].join(',')];
    VD.forEach(function (r) { lines.push([r.day, r.visitors, r.carts, r.checkouts, r.orders, r.conv, r.scroll == null ? '' : r.scroll, r.rage == null ? '' : r.rage, r.quickback == null ? '' : r.quickback].join(',')); });
    var a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([lines.join(String.fromCharCode(10))], { type: 'text/csv' }));
    a.download = 'oscello-visitors.csv'; a.click();
  });
  document.getElementById('vnow').addEventListener('click', function () {
    var b = this, m = document.getElementById('vmsg'); b.disabled = true; m.hidden = false; m.className = 'hint'; m.textContent = 'Asking Clarity…';
    api('/api/visitors/clarity-now', { method: 'POST' }).then(function () { m.textContent = 'Saved today’s Clarity numbers.'; loadVis(); })
      .catch(function (e2) { m.className = 'hint bad'; m.textContent = e2.message; }).then(function () { b.disabled = false; });
  });
  // ---- Left at checkout
  var AB_LOADED = false;
  function abMsg(r) {
    var first = (r.name || '').split(' ')[0];
    return 'Assalam o Alaikum' + (first ? ' ' + first : '') + ', Oscello se baat kar rahe hain. Aap ne ' + r.items.join(', ') +
      ' ka order shuru kiya tha lekin complete nahi hua. Koi masla tha? Is link se ek tap mein order complete kar sakte hain: ' + r.recover +
      ' Koi sawal ho to isi chat mein poochh lein.';
  }
  function loadAb(day) {
    var list = document.getElementById('alist'); list.className = 'empty'; list.textContent = 'Loading…';
    api('/api/abandoned?day=' + day).then(function (j) {
      AB_LOADED = true;
      var rows = j.rows || [], withNo = rows.filter(function (r) { return r.wa; }).length;
      var total = rows.reduce(function (s, r) { return s + r.total; }, 0);
      if (day === pkDay(0)) { var h = document.getElementById('h-ab'); h.textContent = rows.length ? rows.length + ' left today' : 'None today'; h.className = 'hmeta' + (rows.length ? ' warn' : ''); }
      document.getElementById('astats').innerHTML = '<div><span>Left at checkout</span><b>' + rows.length + '</b></div><div><span>With a phone number</span><b>' + withNo + '</b></div><div><span>Value left</span><b>' + rs(total) + '</b></div>';
      if (!rows.length) { list.textContent = 'Nobody left at checkout on this day.'; return; }
      var rec = clarityRec(j.project, day);
      list.className = '';
      list.innerHTML = rows.map(function (r, i) {
        return '<div class="acard"><div class="atop"><div><b>' + esc(r.name || 'No name given') + '</b><small>' + esc(pkTime(r.at)) + (r.phone ? ' · ' + esc(phoneFmt(r.wa || r.phone)) : ' · no phone number') + '</small>' +
          (r.address || r.city ? '<small>' + esc([r.address, r.city].filter(Boolean).join(', ')) + '</small>' : '<small>No address given</small>') + '</div><span class="atotal">' + rs(r.total) + '</span></div>' +
          '<div class="aitems">' + r.items.map(esc).join('<br>') + '</div>' +
          '<div class="aacts">' +
            (r.wa ? '<a class="wa" target="_blank" rel="noopener" href="https://wa.me/' + r.wa + '?text=' + encodeURIComponent(abMsg(r)) + '">WhatsApp</a>' : '<span class="aacts"><button type="button" class="off">No WhatsApp number</button></span>') +
            '<button type="button" data-copy="' + i + '">Copy checkout link</button>' +
            (rec ? '<a target="_blank" rel="noopener" href="' + rec + '">Recordings</a>' : '') +
          '</div></div>';
      }).join('');
      list.querySelectorAll('[data-copy]').forEach(function (b) {
        b.addEventListener('click', function () { navigator.clipboard.writeText(rows[Number(b.dataset.copy)].recover).then(function () { b.textContent = 'Copied'; }); });
      });
    }).catch(function (e) {
      list.textContent = /access|scope|denied/i.test(e.message) ? 'The app needs permission to read abandoned checkouts (read_orders). Please reauth.' : e.message;
    });
  }
  document.getElementById('adays').addEventListener('click', function (e) {
    var b = e.target.closest('.chip[data-v]'); if (!b) return;
    this.querySelectorAll('.chip').forEach(function (c) { c.classList.toggle('on', c === b); });
    loadAb(pkDay(Number(b.dataset.v)));
  });
  document.getElementById('adate').addEventListener('change', function (e) {
    if (!e.target.value) return;
    document.querySelectorAll('#adays .chip').forEach(function (c) { c.classList.toggle('on', c.classList.contains('adate')); });
    loadAb(e.target.value);
  });
  loadAb(pkDay(0));
  function show(t) {
    if (!document.querySelector('[data-panel="' + t + '"]')) t = 'home';
    document.querySelectorAll('.panel').forEach(function (p) { p.hidden = p.dataset.panel !== t; });
    document.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('on', b.dataset.tab === t); });
    try { history.replaceState(null, '', '#' + t); } catch (e) {}
    window.scrollTo(0, 0);
    if (t === 'visitors' && !VLOADED) loadVis();
  }
  document.querySelectorAll('[data-tab],[data-go]').forEach(function (b) { b.addEventListener('click', function () { show(b.dataset.tab || b.dataset.go); }); });
  show((location.hash || '#home').slice(1));
  // Swipe left / right on a phone to go to the next / previous tab.
  // Not when the finger starts on something that scrolls sideways (tables, tabs, chips), a field or the picture viewer.
  (function () {
    var x0 = 0, y0 = 0, t0 = 0, skip = false;
    function sideScroller(el) {
      for (; el && el !== document.body; el = el.parentElement) {
        if (/^(INPUT|TEXTAREA|SELECT|CANVAS|VIDEO)$/.test(el.tagName)) return true;
        var o = getComputedStyle(el).overflowX;
        if ((o === 'auto' || o === 'scroll') && el.scrollWidth > el.clientWidth + 2) return true;
      }
      return false;
    }
    document.addEventListener('touchstart', function (e) {
      if (e.touches.length !== 1) { skip = true; return; }
      var t = e.touches[0]; x0 = t.clientX; y0 = t.clientY; t0 = Date.now();
      skip = !document.getElementById('pmodal').hidden || sideScroller(e.target);
    }, { passive: true });
    document.addEventListener('touchend', function (e) {
      if (skip) return;
      var t = e.changedTouches[0], dx = t.clientX - x0, dy = t.clientY - y0;
      // a deliberate swipe only: at least a third of the screen wide, mostly sideways, not too slow
      var need = Math.max(120, window.innerWidth * 0.33);
      if (Math.abs(dx) < need || Math.abs(dy) > Math.abs(dx) * 0.4 || Date.now() - t0 > 650) return;
      var tabs = [].slice.call(document.querySelectorAll('.tab')).map(function (b) { return b.dataset.tab; });
      var cur = tabs.indexOf((location.hash || '#home').slice(1));
      if (cur < 0) cur = 0;
      var next = dx < 0 ? cur + 1 : cur - 1;
      if (next < 0 || next >= tabs.length) return;
      show(tabs[next]);
      var on = document.querySelector('.tab.on');
      if (on && on.scrollIntoView) on.scrollIntoView({ inline: 'center', block: 'nearest' });
      var p = document.querySelector('.panel:not([hidden])');
      window.scrollTo(0, window.scrollY);
      if (p && !matchMedia('(prefers-reduced-motion: reduce)').matches) {
        p.classList.remove('swl', 'swr'); void p.offsetWidth; p.classList.add(dx < 0 ? 'swl' : 'swr');
      }
    }, { passive: true });
  })();
  document.getElementById('tlbtn').addEventListener('click', function () {
    var out = document.getElementById('tlout'), n = document.getElementById('tln').value.trim();
    if (!n) return; out.hidden = false; out.textContent = 'Looking for order…';
    api('/api/tracklink?n=' + encodeURIComponent(n)).then(function (j) {
      out.innerHTML = '<b>' + esc(j.order) + '</b> · ' + esc(j.status || '') + '<br>' + esc(j.link) +
        '<div class="acts"><a class="chip" href="' + esc(j.link) + '" target="_blank" rel="noopener">Open</a><button type="button" class="chip" id="tlcopy">Copy link</button></div>';
      document.getElementById('tlcopy').addEventListener('click', function (e) { navigator.clipboard.writeText(j.link).then(function () { e.target.textContent = 'Copied'; }); });
    }).catch(function (e2) { out.textContent = e2.message; });
  });
  document.getElementById('tln').addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); document.getElementById('tlbtn').click(); } });
  // ---- WhatsApp message style
  var ST = null, SAMPLE = 'https://cdn.shopify.com/s/files/1/0726/9439/9219/files/Hb82151420065408cb68608d4aa3c647c1.jpg?v=1759869752';
  var BODY = 'Assalam o Alaikum {1}, Oscello se order karne ka shukriya!\\n\\n*Order:* {2}\\n*Items:* {3}\\n*Total:* Rs {4} (delivery charges samait)\\n*Address:* {5}\\n\\nOrder confirm karne ke liye *Rs 100 Easypaisa* par bhej kar screenshot yahan share karein. Yeh Rs 100 aap ke bill se kam ho jayenge, baqi payment delivery par cash.\\n\\n*Easypaisa:* 0332 4101479\\n*Account name:* Usama Nadeem Khan\\n\\n*Apna address check kar lein.* Mukammal address mein yeh zaroori hai:\\n- Ghar / gali number\\n- Ilaqa / road\\n- Mashhoor jagah (landmark)\\n- Extra phone number\\n\\nAddress mein kami ho to yahan likh kar bhej dein, ya neeche button se khud theek kar lein.';
  var SAMPLES = { 1: ['name', 'Mushtaq'], 2: ['order', '#8479'], 3: ['items', 'Winter Gloves (Grey) × 1'], 4: ['total', '999'], 5: ['address', 'Near Lepord Office, Swri Bazar, Buner'] };
  function waFormat(t) { return esc(t).replace(/\\*([^*\\n]+)\\*/g, '<b>$1</b>'); }
  function photo(st) {
    var u = new URL(SAMPLE);
    if (st.frame) { u.searchParams.set('width', '573'); u.searchParams.set('height', '300'); u.searchParams.set('pad_color', st.frameColor); }
    else u.searchParams.set('width', '600');
    u.searchParams.set('format', 'pjpg');
    return u.toString();
  }
  function renderStyle() {
    if (!ST) return;
    document.querySelectorAll('#st-frame .chip').forEach(function (b) { b.classList.toggle('on', (b.dataset.v === '1') === ST.frame); });
    document.getElementById('st-colorbox').hidden = !ST.frame;
    document.querySelectorAll('#st-color .chip').forEach(function (b) { b.classList.toggle('on', b.dataset.v === ST.frameColor); });
    document.getElementById('st-pick').value = '#' + ST.frameColor;
    document.getElementById('st-hex').value = '#' + ST.frameColor;
    document.querySelectorAll('#st-bold input').forEach(function (c) { c.checked = !!ST.bold[c.dataset.k]; });
    document.getElementById('pv-img').src = photo(ST);
    document.getElementById('pv-photo').style.background = ST.frame ? '#' + ST.frameColor : '#ddd';
    var txt = BODY.replace(/\\{(\\d)\\}/g, function (m, n) { var s = SAMPLES[n]; return ST.bold[s[0]] ? '*' + s[1] + '*' : s[1]; });
    document.getElementById('pv-text').innerHTML = waFormat(txt);
  }
  function setColor(hex) { hex = String(hex || '').replace('#', '').toUpperCase(); if (/^[0-9A-F]{6}$/.test(hex)) { ST.frameColor = hex; renderStyle(); } }
  document.getElementById('st-frame').addEventListener('click', function (e) { var b = e.target.closest('.chip'); if (!b) return; ST.frame = b.dataset.v === '1'; renderStyle(); });
  document.getElementById('st-color').addEventListener('click', function (e) { var b = e.target.closest('.chip'); if (b) setColor(b.dataset.v); });
  document.getElementById('st-pick').addEventListener('input', function (e) { setColor(e.target.value); });
  document.getElementById('st-hex').addEventListener('change', function (e) { setColor(e.target.value); });
  document.getElementById('st-bold').addEventListener('change', function (e) { var c = e.target; if (c.dataset.k) { ST.bold[c.dataset.k] = c.checked; renderStyle(); } });
  document.getElementById('st-save').addEventListener('click', function () {
    var b = this, m = document.getElementById('st-msg');
    b.disabled = true; m.hidden = false; m.className = 'hint'; m.textContent = 'Saving…';
    api('/api/wa-settings', { method: 'POST', body: JSON.stringify(ST) }).then(function (j) {
      ST = j.settings; renderStyle(); m.textContent = 'Saved. The next message uses this style.';
    }).catch(function (e2) { m.className = 'hint bad'; m.textContent = e2.message; }).then(function () { b.disabled = false; });
  });
  api('/api/wa-settings').then(function (j) { ST = j.settings; renderStyle(); }).catch(function () {});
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
      cur.msg = msg; cur.phone = body.phone;
      document.getElementById('wasendmsg').hidden = true;
      var ws = document.getElementById('wasend'); ws.disabled = false; ws.textContent = 'Send picture on WhatsApp';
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
  document.getElementById('wasend').addEventListener('click', function () {
    if (!cur) return;
    var b = this, m = document.getElementById('wasendmsg');
    if (!cur.phone || !String(cur.phone).trim()) { m.hidden = false; m.className = 'hint bad'; m.textContent = 'Write the customer’s WhatsApp number above first.'; return; }
    b.disabled = true; b.textContent = 'Sending…'; m.hidden = true;
    var img = document.getElementById('cv').toDataURL('image/jpeg', 0.92);
    api('/api/vouchers/whatsapp', { method: 'POST', body: JSON.stringify({ phone: cur.phone, caption: cur.msg, image: img, code: cur.code, name: cur.name }) }).then(function () {
      b.textContent = 'Sent on WhatsApp'; m.hidden = false; m.className = 'hint'; m.textContent = 'The picture and message were sent to ' + cur.phone + '.';
    }).catch(function (e2) {
      b.disabled = false; b.textContent = 'Send picture on WhatsApp'; m.hidden = false; m.className = 'hint bad'; m.textContent = e2.message;
    });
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
