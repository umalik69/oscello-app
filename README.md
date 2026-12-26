# Oscello helper app

A small Cloudflare Worker for the Oscello Shopify store (amin04-qp.myshopify.com).

What it does:
- **New order** → creates the order's tracking page (`/pages/track/osc-<order>-<code>`) with status "Confirmation pending" (or "Confirmed" if already paid), city and items, and saves the link on the order (`custom.tracking_link`).
- **Order fulfilled with a tracking number** → page shows "Dispatched", the courier, the tracking number and a "Track live" link (PostEx link built automatically).
- **Order cancelled** → page shows "Cancelled".
- **Every 3 hours** → asks PostEx about dispatched parcels and marks delivered ones "Delivered".

No passwords or tokens are stored in this repository. They go into Cloudflare as secrets.

## Setup (one time)

### 1. Shopify app (Partners dashboard)
1. Apps → your app → **Configuration**:
   - App URL: `https://oscello-app.<your-subdomain>.workers.dev/auth`
   - Allowed redirection URL: `https://oscello-app.<your-subdomain>.workers.dev/auth/callback`
2. **API access → Protected customer data access**: request access to **Name, Phone and Address** (needed to read the order's phone and city). Fill the short form; for a custom app this is usually approved straight away.
3. Compliance webhooks (customer data request, customer redact, shop redact): set all three to `https://oscello-app.<your-subdomain>.workers.dev/webhooks`.
4. Distribution → **Custom distribution** → store `amin04-qp.myshopify.com`.
5. Copy the **Client ID** and **Client secret** (keep them private).

### 2. Cloudflare
1. **Storage & Databases → D1 → Create** → name `oscello-db`. Copy its **Database ID** into `wrangler.toml` (`database_id`).
2. Open the database → **Console** → paste everything from `schema.sql` → Execute.
3. **Workers & Pages → Create → Import a repository** → choose `umalik69/oscello-app` → Deploy.
4. Worker → **Settings → Variables and Secrets** → add as **Secret**:
   - `SHOPIFY_CLIENT_ID`
   - `SHOPIFY_CLIENT_SECRET`
   - `POSTEX_TOKEN` (from the PostEx merchant portal)
5. Check `POSTEX_TRACK_URL` in `wrangler.toml` against the PostEx API documentation.

### 3. Install
Open `https://oscello-app.<your-subdomain>.workers.dev/auth` once and approve. You should see "Oscello helper installed".

## Tests
```
npm test
```
