# Douyin Mini Games platform adapter

Native-JavaScript adapter with dependency injection. It is not a Mini Game submission, a live ad test, or a hosted service. No credential, AppID, ad unit, telemetry schema, or user data is included. Storage, ads and telemetry are off unless configured independently.

```js
import { createDouyinPlatform } from './index.mjs';
const platform = createDouyinPlatform({
  tt: platformHost,
  namespace: 'project-save-1',
  enableStorage: true,
  saveVersion: 1,
  // Omit advertising entirely unless platform/placement authority is verified.
  advertising: {
    enabled: approvedAdPlacement,
    adUnitId: configuredAdUnit,
    placements: { continue: { dailyLimit: 1 } },
  },
  telemetry: {
    enabled: approvedAnalytics,
    consent: hasAnalyticsConsent,
    events: { round_done: { route: ['direct', 'bank'], won: 'bool', score: 'int' } },
  },
});
```

- **Save:** `read()` returns `{ version, revision, data }`. `write({ expectedRevision, version, data })` checks same-version revision; `migrate({ expectedRevision, toVersion, transform })` explicitly transforms forward. Keep one adapter owner per namespace; maps are not a cross-device database and the checksums only detect corruption. Two alternating verified slots retain fallback bytes, not an anti-cheat signature. Any rejected or uncertain write must be reconciled by reading before advancing the game.
- **Ad:** invoke `ads.watch({ placement, attemptId, userInitiated: true })` only from the user's explicit optional ad action. Multiple game placements share the host's one configured rewarded-video instance. Promise fulfillment is never reward evidence. Only the active invocation's host close with literal `isEnded: true` can record an `EARNED` local receipt. Unknown or timed-out presentation is quarantined until its terminal callback or runtime restart; gameplay continues without a reward. Use a stable non-personal attempt ID, not a retry loop. Entitlement/journal scope is device-local, and attempts are retained for seven Beijing-time date buckets.
- **Claim:** `ads.claim({ receiptId, expectedRevision, apply })` marks the receipt claimed and changes progress in one local save. `apply` must be synchronous and pure: do not issue money, network requests, out-of-band effects or analytics from it. `ads.inspect()` reads unclaimed/claimed receipts. Do not treat client-side ad receipts as backend payment or cross-device economy authority.
- **Telemetry:** `enqueue({ name, eventId, fields })` and `flush({ limit })` require consent. Configure `event_id` and each allowlisted field in the platform console. Keep event IDs opaque and omit personal identifiers. A host function returning normally counts as **handed to host**, not delivery. Uncertain dispatch is not automatically retried; `inspect()` exposes only names, event IDs and local lifecycle. `erase()` clears local events when required. `dispose()` removes callbacks and clears a pending adapter timer, never awards a reward.
- No default host-side analytics on startup. Rendering/touch, authorization, reward interpretation, supported host behavior, and account setup still need integration and real-device acceptance. Defaults intentionally preserve the no-ad playable flow.

Primary references: [rewarded video for Mini Games](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/api/javascript-api/ads/tt-create-rewarded-video-ad), [host callback practice](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/api/javascript-api/ads/rewarded-video-ad/videoAdNotice), [native storage](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/api/javascript-api/data-caching/tt-set-storage-sync), [custom analytics](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/api/javascript-api/data-analysis/tt-report-analytics).

Verification: `node --test packages/douyin-platform/index.test.mjs`. Local host doubles only.
