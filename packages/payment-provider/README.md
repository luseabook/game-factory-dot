# Stripe payment provider boundary

A server-side provider adapter for payment intent initialization, source-bound refunds, Connect transfers, authenticated reconciliation, and raw signed event verification. **It never starts a listener, chooses a recipient, confirms a charge, or transfers funds on its own.** It has no default HTTP transport, no embedded credentials and does not run automatically. Tests use injected in-memory responses; there are no verified Stripe account, bank, contract or live money results here.

```js
import { createStripeTestAdapter } from './index.mjs';
const adapter = createStripeTestAdapter({
  enabled: true, secretKey: secretStore.testKey, webhookSecret: secretStore.webhookSecret,
  transport: yourApprovedTransport
});
```

`transport({ method, url, headers, body, redirect: 'error' })` receives only the fixed `https://api.stripe.com/v1/` resource paths and form data. Only inject an HTTPS transport which honors redirect refusal and never logs authorization headers, secrets, raw signed callbacks, payment details, or reconciliation input. Responses are `{ status, data }` or a Fetch-like response. The pinned API version is explicit and can be overridden only by deploy configuration.

## Instructions and evidence

- Every call needs the server's immutable `{ orderId, instructionId, kind, amountMinor, currency }`. Currency must be lowercase for Stripe. Refunds require `paymentIntentId`; seller transfers require both `sourceChargeId` and `destinationAccount`. Map these from authorized internal records, not from a browser form. Any new connected destination requires separate verification by the host.
- `paymentIntent(instruction)` initializes an unconfirmed intent; there is no client secret in its response, no payment method attached, and no automatic confirmation. Buyer checkout and its authentication are separate integrations. `refund(instruction)` and `transfer(instruction)` use exact provider-side source references. Their POST receipt stays **PENDING**, even if Stripe's immediate response appears terminal.
- The adapter supports only `COLLECT`, `REFUND` and `SELLER`. Warranty holds/releases, commission accounting and actual payout availability need distinct institutional contracts and adapters. A transfer object is not proof that a destination's bank account received funds.
- Preserve the same immutable instruction and retry key after an unknown result; reconcile before deciding to resend. `retrieve({ expected, providerObjectId })` only checks the expected class and object; a failed or missing lookup must not be interpreted as absence of funds. Do not re-send blindly after the provider's idempotency window. Root-owned durable storage must hold the provider object reference, idempotency key state and authorization; this package intentionally does not write ledgers.
- For webhook normalization pass raw request bytes and the unmodified `Stripe-Signature` header, then match immutable order, type, amount, currency, object ID when known, and links to the original funding/provider records. `verifyWebhook({ rawBody, signature, expected })` separates `PENDING`, terminal, unbound and reversal/reconcile. `verifyMarketWebhook` returns only a validated terminal receipt with uppercase currency, or `null`; do not trust a non-provider client body with that receipt's shape. Persist and dedupe Stripe event IDs and reject state regressions from out-of-order delivery. Handle transfer reversals in reconciliation instead of posting a second settlement. Stripe Refund objects lack `livemode`; the trusted credential or signed event envelope supplies mode.

## Explicit live-mode integration path

`createStripeAdapter` defaults to **TEST**. The restricted LIVE branch requires a restricted `rk_live_…` credential, `enabled: true`, a separate `liveTransportEnabled: true` switch, and authenticated deployment configuration `liveAuthority: { enabled: true, providerContractRef, aggregatorAuthRef, instructions }`. The immutable allowlist compares exact frozen order/instruction, type, amount, currency, and paying-source/destination links. A separately supplied runtime authorization callback `authorizeLiveInstruction(checked)` must synchronously confirm the exact expected branch and operation. These server-side eligibility controls do not stand in for legal/merchant verification, a buyer personally confirming payment, or connected-account approval. They must never be enabled from a webpage, user JSON, or the mere presence of a key. No live runner or public webhook is enabled by this package.

Primary references: [payment intents](https://docs.stripe.com/api/payment_intents/create), [refunds](https://docs.stripe.com/api/refunds/create), [Refund fields](https://docs.stripe.com/api/refunds/object), [Connect transfers](https://docs.stripe.com/api/transfers/create), [idempotent requests](https://docs.stripe.com/api/idempotent_requests), [raw webhook signatures](https://docs.stripe.com/webhooks/signature).

Verification: `node --test packages/payment-provider/index.test.mjs`. Simulated provider messages only, including restricted live gating logic with fake credentials and no network.
