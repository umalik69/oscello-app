// Abandoned checkouts for one day (Pakistan time): who started checkout and did not order,
// with their address, items, a one-tap recovery link, and a ready WhatsApp message.
import { waPhone } from './lib.js';

function nextDay(d) {
  const t = new Date(d + 'T00:00:00Z'); t.setUTCDate(t.getUTCDate() + 1);
  return t.toISOString().slice(0, 10);
}

export async function ownerAbandoned(env, gql, url, json) {
  const day = url.searchParams.get('day') || '';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return json({ error: 'Bad date' }, 400);
  const q = `created_at:>='${day}T00:00:00+05:00' AND created_at:<'${nextDay(day)}T00:00:00+05:00'`;
  const d = await gql(env, `query($q: String!) { abandonedCheckouts(first: 100, query: $q, sortKey: CREATED_AT, reverse: true) { nodes {
      id createdAt completedAt abandonedCheckoutUrl
      customer { firstName lastName defaultPhoneNumber { phoneNumber } }
      shippingAddress { firstName lastName phone address1 address2 city }
      billingAddress { phone }
      totalPriceSet { shopMoney { amount } }
      lineItems(first: 10) { nodes { title variantTitle quantity } } } } }`, { q });
  const rows = d.abandonedCheckouts.nodes.filter((c) => !c.completedAt).map((c) => {
    const s = c.shippingAddress || {};
    const cu = c.customer || {};
    const phone = s.phone || (c.billingAddress && c.billingAddress.phone) || (cu.defaultPhoneNumber && cu.defaultPhoneNumber.phoneNumber) || '';
    const name = [s.firstName || cu.firstName, s.lastName || cu.lastName].filter(Boolean).join(' ');
    return {
      id: c.id.split('/').pop(), at: c.createdAt, name, phone, wa: waPhone(phone),
      address: [s.address1, s.address2].filter(Boolean).join(', '), city: s.city || '',
      items: c.lineItems.nodes.map((li) => `${li.title}${li.variantTitle && li.variantTitle !== 'Default Title' ? ` (${li.variantTitle})` : ''} × ${li.quantity}`),
      total: Math.round(Number(c.totalPriceSet.shopMoney.amount) || 0),
      recover: c.abandonedCheckoutUrl,
    };
  });
  return json({ day, rows, project: env.CLARITY_PROJECT || '' });
}
