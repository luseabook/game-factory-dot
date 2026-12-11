# Institutional CNY custody bridge

This is a working **bilateral integration contract**, plus an in-process fixture, not a claim that a particular institution accepts the contract or that the platform can custody funds. The marketplace keeps a CNY accounting mirror. It does not hold money, turn a card processor balance into escrow, or issue its own receipt of funds. Stripe is independent: its test bridge may exercise simulated accounting; live Stripe events do not prove marketplace custody.

## Real funding legs

| Frozen market instruction | Institutional capability | Exact movement |
| --- | --- | --- |
| `COLLECT` | `CUSTODY_COLLECT` | Named buyer reference → contracted CNY custody account |
| `SELLER` | `SELLER_SETTLEMENT` | Custody → seller beneficiary frozen with the original collection |
| `PLATFORM` | `PLATFORM_COMMISSION` | Custody → contracted commission account |
| `WARRANTY_HOLD` | `SEGREGATED_WARRANTY_HOLD` | Custody → distinct contracted warranty custody account |
| `WARRANTY_RELEASE` | `SEGREGATED_WARRANTY_RELEASE` | That exact signed warranty hold → frozen seller, no earlier than the local maturity timestamp |
| `REFUND` | `CUSTODY_REFUND` | Contracted custody → payer bound to the verified collection |

All subsequent legs carry the institution reference and operation digest of their already verified source. A warranty release must use the hold, not merely the collection or an unrelated payment. The control plane rechecks amount, currency, order scope, parties, immutable manifest digest, disputed/cancelled state and source proof before creating a dispatch attempt. The institution is responsible for checking its own due dates, balances, legal account routing and authority, source availability and terminal status before signing.

## Trust and configuration

Use a separate account/config/database for each deployment. Nothing is enabled by default. In your private authority file set `marketEnabled: true`, register a provider identity `{id,tenantId}`, and configure:

- `institution: {enabled:true, mode:'STAGING', providerId, merchantId, origin, capabilityEnvelope, buyerAccounts, sellerAccounts, productionApprovals}`. The market provider and institution ids must match. `origin` is the exact HTTPS origin; no path, redirects, or arbitrary request URL. The buyer/seller maps key approved tenant ids to institution-issued account/mandate references.
- `FACTORY_INSTITUTION_CAPABILITY_PUBKEY_FILE` and `FACTORY_INSTITUTION_SETTLEMENT_PUBKEY_FILE` are independently pinned, different Ed25519 public keys in PEM. The callback server needs these public keys only. Its webhook remains off unless `FACTORY_INSTITUTION_WEBHOOK_ENABLED=operator-reviewed`; enable the upstream TLS edge separately.
- Use `FACTORY_INSTITUTION_MERCHANT_KEY_FILE` (Ed25519 private key, restricted to the outbound bridge) for authenticated requests. No receipt key or capability signing key should be deployed to this platform.
- The CLI requires `FACTORY_INSTITUTION_BRIDGE_ENABLED=operator-reviewed`, plus the standard authority file and DB configuration. `PRODUCTION` additionally requires a separately signed production institutional capability, `FACTORY_APPROVE_INSTITUTION_PRODUCTION=operator-reviewed`, and a second operator’s unexpired exact `productionApprovals` entry `{approved:true,purpose,operationId,instructionSha256,operatorRef,expiresAt}` for each `dispatch` or `reconcile`. Production approval is not inherited from staging. Provider contract and regulatory approval reference fields are claims in the pinned authority’s signed capability and must be independently verified before real use.

The authority-signed capability envelope has `payload` (base64url of the exact JSON UTF-8 document) and `signature` (base64url, unpadded Ed25519). Its document fields are `protocol:'game-factory-institution-settlement-v1', capabilityId, mode, providerId, merchantId, origin, currency:'CNY', contractRef, regulatoryApprovalRef, custodyAccountRef, warrantyAccountRef, platformAccountRef, settlementKeySha256, merchantKeySha256, scopes, issuedAt, expiresAt`. Account labels are distinct, key digests are SHA-256 of Ed25519 SPKI DER, and times are Unix milliseconds (max 366-day validity). Each scope grants only its corresponding leg.

## Wire contract

All signatures are Ed25519 over exact UTF-8 bytes prefixed with `game-factory-institution-settlement-v1:<purpose>\n`. The purpose is `capability`, `dispatch`, `reconcile`, or `receipt`. JSON is a UTF-8 object without duplicate keys; detached signatures are sent in `X-Game-Factory-Institution-Signature` (base64url, unpadded). Bound message maximum: 64 KiB.

- Merchant POST `/v1/custody/dispatch` or `/v1/custody/reconcile`: `{protocol,purpose,mode,providerId,merchantId,capabilityId,instruction,instructionSha256,operationId,signedAt}`. `Idempotency-Key` is `operationId`. The institution must preserve claim-once operation idempotency durably, compare exact frozen instruction digests for a key, and treat reconcile as read only.
- The canonical instruction JSON is compact (no whitespace) in this field order: `instructionId,orderId,manifestSha256,kind,amountMinor,currency,buyerTenantId,sellerTenantId,beneficiaryAccountRef,sourceAccountRef,destinationAccountRef,sourceOperationId,sourceInstitutionRef,notBefore`. Always include null where applicable. `amountMinor` is positive safe integer fen. `instructionSha256` is its SHA-256 digest. `operationId` is the SHA-256 of the compact JSON array `[protocol,mode,providerId,merchantId,instructionSha256]`.
- Institution responses and asynchronous POST to `/commercial/provider/institution-webhook`: `{protocol,mode,providerId,merchantId,capabilityId,receiptId,institutionRef,operationId,instructionSha256,instruction,result,occurredAt,signedAt}`. Preserve a stable, unique `institutionRef` per operation. `result` is `SUCCEEDED`, `NOT_ACCEPTED` (definitive refusal), or `UNKNOWN` (not settled). Use stable receipt ids for re-delivery. Sign within five minutes of delivery; a delayed delivery may be re-signed with the same receipt id/result while preserving the actual occurrence time and frozen binding. After capability rotation, use a current correctly scoped capability and keep the prior operation reference.
- HTTP 2xx and even a signed synchronous observation **do not** update local marketplace balances. Only a separately received raw signed webhook with an existing frozen dispatch record enters the marketplace receipt transaction. Duplicates replay safely. Unknown does not unlock or credit anything; conflicting final results require manual institution reconciliation. No response, unsuitable response, or ambiguous network effects never trigger resend.

Typical CLI flow (from the authorized deployment, not a development fixture):

```sh
node scripts/commercial-institution-bridge.mjs prepare <instruction-id>
node scripts/commercial-institution-bridge.mjs dispatch <instruction-id>
node scripts/commercial-institution-bridge.mjs reconcile <instruction-id>
```

`prepare` prints the operation and instruction digests, never sends; an explicit approval binds those digests. `dispatch` persists the attempt before network I/O and refuses a second dispatch. `reconcile` queries only that same operation, reports signed observation, and does not mutate balances. Unknown, missing or revoked institutional permission must remain gated; never clear a dispatch journal simply to retry.

`node --test packages/institutional-settlement/integration.test.mjs` tests real market accounting with injected fake institution, Ed25519 verification, maturity, amount and source binding, retry ambiguity, and exact production allowlisting. No vendor test endpoint, contract, license, real account, credential, or money was exercised.
