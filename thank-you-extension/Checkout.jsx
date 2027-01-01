// Oscello: "one last step" box on the Thank you page.
// Shows the Rs 100 Easypaisa step and a button to the customer's own tracking page.
import '@shopify/ui-extensions/preact';
import {render} from 'preact';

const EASYPAISA_NUMBER = '0332 4101479';
const EASYPAISA_NAME = 'Usama Nadeem Khan';
const HELP_WHATSAPP = '0306 4551533';
const ADVANCE = 100;
const APP_URL = 'https://oscello-app.sheerdil79.workers.dev';

export default function extension() {
  render(<Extension />, document.body);
}

function money(n) {
  return 'Rs ' + Math.max(0, Math.round(n)).toLocaleString('en-US');
}

function Extension() {
  const order = shopify.orderConfirmation.value?.order;
  const token = shopify.checkoutToken.value;
  const total = Number(shopify.cost.totalAmount.value?.amount || 0);

  const orderId = order?.id ? String(order.id).split('/').pop() : '';
  const trackUrl = orderId && token
    ? `${APP_URL}/track/go?o=${orderId}&t=${encodeURIComponent(token)}`
    : 'https://oscello.com/pages/track-order';

  return (
    <s-box border="base" borderRadius="large" padding="base" background="subdued">
      <s-stack gap="base">
        <s-heading>One last step to confirm your order</s-heading>
        <s-text>Your order is placed. We start packing once the Rs {ADVANCE} advance arrives.</s-text>

        <s-stack gap="small-200">
          <s-text type="strong">1. Send Rs {ADVANCE} by Easypaisa / NayaPay</s-text>
          <s-box border="base" borderRadius="base" padding="small-100" background="base">
            <s-stack direction="inline" gap="base" alignItems="center" justifyContent="space-between">
              <s-stack gap="none">
                <s-text type="strong">{EASYPAISA_NUMBER}</s-text>
                <s-text color="subdued">{EASYPAISA_NAME} · Easypaisa / NayaPay</s-text>
              </s-stack>
              <s-button variant="secondary" command="--copy" commandFor="osc-easypaisa">Copy</s-button>
            </s-stack>
          </s-box>
          <s-clipboard-item id="osc-easypaisa" text={EASYPAISA_NUMBER.replace(/\s/g, '')}></s-clipboard-item>
        </s-stack>

        <s-text type="strong">2. Upload the payment screenshot on your tracking page</s-text>
        {total > ADVANCE ? (
          <s-text type="strong">3. Pay the rest ({money(total - ADVANCE)}) in cash when the parcel arrives</s-text>
        ) : (
          <s-text type="strong">3. Pay the rest in cash when the parcel arrives</s-text>
        )}

        <s-button variant="primary" href={trackUrl} target="_blank">Upload screenshot &amp; track order</s-button>

        <s-banner tone="warning">
          This number is only for Easypaisa / NayaPay payments. Please don't call or WhatsApp it. For help, WhatsApp us on {HELP_WHATSAPP}.
        </s-banner>
      </s-stack>
    </s-box>
  );
}
