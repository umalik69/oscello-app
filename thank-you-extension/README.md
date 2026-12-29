# Oscello Thank You (Shopify checkout UI extension)

The "One last step to confirm your order" box on the Thank you page.

- Shopify app: Oscello-Thank-You (Dev Dashboard org 257570268, app 466057723905)
- Extension folder on the laptop was: D:\Oscello\oscello-thank-you\extensions\thank-you-block
- `src/Checkout.jsx` = the file here
- In `shopify.extension.toml` only two lines were changed from the template:
  - name = "Oscello next step"
  - target = "purchase.thank-you.block.render"
- The button opens `https://oscello-app.sheerdil79.workers.dev/track/go?o=<order id>&t=<checkout token>`,
  which sends the buyer to their own tracking page (see goToTracker in src/index.js).

To change it later: install Node.js + `npm install -g @shopify/cli@latest --allow-scripts=esbuild`,
`shopify app init` is NOT needed again: run `shopify app config link` in a new folder with this code,
or ask Claude to rebuild the folder, then `shopify app deploy`.
