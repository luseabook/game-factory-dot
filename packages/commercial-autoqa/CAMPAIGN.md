# Campaign AutoQA evidence

Use `makeCampaignPlan`, `captureCampaign` and `verifyCampaignReceipt` from `campaign.mjs`. The caller locks the normalized campaign, the tenant/ownership epoch/project/version/artifact/build/ruleset and the authored seeds before capture. The worker verifies the signed immutable compiler or art-promotion package, starts Chromium with a fresh touch profile, and accepts only local allowlisted static resources. It uses visible buttons and accessible readouts. No hidden game state, save editing, seed override, ad controls, fallback selection, or alternate thresholds are used.

- **First session:** one continuous real playthrough of every authored level by the fixed Skill policy, with per-level start/end PNGs, all touches, actual score, and first gameplay progress measured from each Start. Isolated Idle and Random cases at each same initial level state use naturally earned Skill prefix wins rather than jumps or fixtures injected into the game. The ratio remains at least **1.6**, the first reward at most **10 seconds**, and any Idle win fails. The worker has no ad action and blocks out-of-build requests; the result does not certify an advertising SDK or an external production network.
- **Later session:** after earning the wallet, the browser buys both upgrades; ownership and the debited wallet survive real reload, and the upgrades become ready only on the next run. The route campaign has an isolated equal-prefix control for one blocked route versus an armed shield and verifies the capacitor restores energy without changing a gameplay turn. It finishes every level of the upgraded run, verifies its final settlement with pure replay, and signs each actual second-run end frame. Other supported campaign families only attest persistence and the second clear here; they do not claim a matched ability effect.
- **Digital sound:** the same immutable campaign is reopened at its authored launch level for calibrated real Chromium/PulseAudio comparisons. The five required signed 48 kHz mono PCM clips measure reference, reward, nonreward, idle and muted output. The verifier recomputes the sound checks from PCM. This is rendered digital loopback at the launch level, not microphone/live speaker output or validation of other levels' audio.
- **Judgment:** `PASS_FOR_REVIEW` is machine-only preflight and still requires independent review. A signed collector failure is not a play result. Real humans, ongoing retention, physical devices and commercial/platform approvals are outside this evidence.

With Playwright, Chromium and PulseAudio (`pulseaudio` and `pacat`) available:

```sh
FACTORY_CAMPAIGN_BROWSER=1 FACTORY_BROWSER_EXECUTABLE=/path/to/chromium \
  node --test packages/commercial-autoqa/campaign.test.mjs
```

The suite keeps the original authored weak 20%-obstacle launch level as a distinct real-browser regression: the campaign clears, but its 1.5 Skill/Random ratio fails the unchanged 1.6 rubric. The current authored campaign is predeclared at different build/source digests with the same three seeds and tighter launch-level decisions. The suite also rejects changed PCM, substituted PNG, wrong keys, omitted audio, and an incomplete aged run.
