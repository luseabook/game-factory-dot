# 商城公开目录与买方记录

Anonymous routes are read-only. The authenticated buyer facade forwards only
the scoped marketplace steps below. It is denied by default. Serving it requires market
authorization, explicit storefront enablement, and an exact per-listing public
approval resolved by the control plane. Every public card additionally rechecks
the live, frozen market terms against the existing release, owner, version,
assessment and rights authorities. A locked, sold, delisted, revoked or stale
listing returns the same not-found shape as an unknown ID. A network deployment
must put rate limits and the approved gateway in front of the anonymous index.

- `GET /storefront/api/listings?q=&sku=A|B&limit=20&cursor=` returns
  `{listings,nextCursor}`. Every card contains only safe codename, listing ID
  and revision, SKU, published price and currency, availability, and the generic
  authorization-history disclosure. The database reads at most 251 candidates
  per request, and revalidation processes at most 250. When a scan window
  contains no eligible results, an empty page may still have a continuation.
  Cursors are AEAD-encrypted with a process-local key, scoped to filters and
  invalid after restart or filter changes. Restart browsing without a cursor
  if the service rejects one.
- `GET /storefront/api/listings/:id` returns `{listing}` under the same gate.
- Commercial `storefront.purchases` takes optional `listingId,limit,cursor`;
  `storefront.purchase` takes `orderId` (or `lockId`). Both require the
  initiating buyer's authenticated tenant **and** initiating user, evidenced
  by the original lock event. The buyer sees the published price and ledger
  summaries of contract, collection/refund, ownership, and dispute status, but
  not payment instrument or account information, receipt IDs, vendor details,
  private evidence, settlement balances, source, or legal documents.

Authenticated mutations use the control plane's existing idempotency key and
optimistic revision. Each returns only `{purchase}`:

| Action | Exact body | Boundary |
| --- | --- | --- |
| `storefront.lock` | `{listingId,revision,evidenceRef}` | Rechecks current approved public card, then the existing buyer-qualification lock. |
| `storefront.record_contract` | `{orderId,revision,evidenceRef}` | Records already-effective contract evidence through the existing market authority. It does not sign a contract. |
| `storefront.request_payment` | `{orderId,revision}` | Requires effective contract and no existing collection instruction; records only a `COLLECT` intent. It does not contact or charge a payment provider. |
| `storefront.confirm_transfer` | `{orderId,revision}` | Requires effective contract and verified collection, records the originating buyer's confirmation only. It does not move ownership. |

Status includes `canRecordContract`, `canRequestPayment`, `canConfirmTransfer`,
`buyerConfirmed` and `sellerConfirmed`. A pending, unknown, or rejected
collection does not enable confirmation or a second collection. A verified
receipt and seller action remain separate from the buyer's confirmation.
The buyer facade never returns source, credential, receipt, contract evidence,
or payout instructions. Tests run entirely locally; licensed preview continues
to use its separate endpoint and authority.

```sh
node --test packages/commercial-storefront/index.test.mjs packages/commercial-market/index.test.mjs tests/commercial-server-flow.test.mjs
```
