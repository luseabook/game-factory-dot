# 蓝图编译器 · 四类原生 H5 灰盒

用严格 JSON 参数生成真正可玩的静态包。**蓝图不是脚本设计语言**：不能添加代码、表达式、文件名、模块、外部链接、资源、JS 回调或任意绘制指令。编译器只读取仓库内的可信模板和规则文件，可产出可复玩、可验签的独立 HTML/CSS/JS 文件，不依赖构建中下载 npm 包。

## 蓝图契约

顶层字段恰好为 `schemaVersion:1`、`id`、`title`、`family`、`seed`（无符号 32 位整数）与 `rules`。ID 只接受 3–40 个小写 ASCII 字母、数字或短横线且首字为字母；标题 1–40 个纯文本字符。

| 类别 | 所有规则参数 | 玩法 |
| --- | --- | --- |
| `dodge-collect` | `lanes`: 3–5；`turns`: 6–20；`lives`: 1–4；`target`: 1–turns | 每回合移动一条航道、保持或回撤，避开扰流并收集可见光点；碰撞耗完整度，收集不足或耗尽完整度则失败。 |
| `route-choice` | `rounds`: 4–12；`startEnergy`: 4–16；`maxEnergy`: startEnergy–24；`target`: 1–rounds；`obstacleRate`: 20–80 | 直达省电，但有隔断时必须考虑较贵的绕行；每回合回充，是否预留能量关系到后续投递。首两回合固定呈现两种局势，其余按规则种子生成。 |
| `crate-push` | `grid`: 5–9 列、5–9 行的字符串网格；`moveLimit`: 6–60 | 在网格中行走，从另一侧推动箱子，不能拉箱或穿墙；所有箱子进仓即胜，耗尽行动次数则失败。网格使用 `#` 墙、`.` 地、`P` 玩家、`B` 箱、`G` 仓位、`+` 玩家在仓位、`*` 箱在仓位。四周须封墙且箱数等于仓位数。该家族的版图按已编译网格固定。 |
| `sequence-memory` | `rounds`: 3–6；`initialLength`: 2–4；`maxMistakes`: 1–3；`colors`: 3–4 | 每轮先揭示颜色与色名，玩家主动隐藏后按顺序复现；答对整组后长度加一，耗尽容错则失败。默认种子可按同一规则重放。 |

四类的胜败都由实际操作、局势和状态算出，不凭文案、按钮名称或展示分数假定结果。打开构建时可以带 `?seed=...`，或在试玩界面直接更换种子，仍使用同一构建和规则。合成样例只是引擎/功能测试，**不构成市场调研、盲测、真实玩家使用或商业质量放行证据**。

四类均有随包离线合成的短音效：操作、奖励、失败和通关使用不同的节奏和音高；没有环境循环或外部音频请求。页面不会在开始或音效按钮收到真实用户手势之前创建音频通道或播放声音。开始前可静音，并可随时立即关停当前音效；每种反馈也保留画面和文字。

## 编译、验签与实例

```js
import {
  blueprintExamples, compileBlueprint, verifyArtifact, simulateBlueprint,
} from './packages/blueprint-engine/index.mjs';
const blueprint = blueprintExamples['route-choice'];
const artifact = compileBlueprint(blueprint, {signingKey: authorizedEd25519PrivateKey});
if (!verifyArtifact(artifact, {verificationKey: pinnedEd25519PublicKey})) throw Error('untrusted');
const attempt = simulateBlueprint(blueprint, {inputs: ['direct', 'detour']});
```

签名覆盖排序后的构建清单，构建摘要覆盖所有路径、MIME、字节大小和 SHA-256；公钥身份由调用方固定，包中的字符串不能自行建立信任。密钥不是蓝图内容也不放入游戏文件。重新签发相同内容不会改变其构建摘要。验签证明指定密钥为这些字节签过，**不证明**内容已通过真实玩家或渠道验收。

用 `legalBlueprintActions(blueprint, state)` 处理分阶段动作，尤其是记忆玩法中的揭示与复现。用 `deriveBlueprintProbe(blueprint, buildSha256)` 选取证据可复现的两种决策对照；未找到方向反转则返回 `null`，不伪造对照证据。

## 测试

```sh
node --test packages/blueprint-engine/*.test.mjs
# 需要已有 Playwright 与可用 Chromium：
FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/blueprint-engine/browser-smoke.mjs
FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/blueprint-engine/browser-audio-smoke.mjs
```

浏览器用例编译并验签四个不同的游戏，启动本地 HTTP 后在 Chromium 用触摸完成四局，再与同一初始状态和操作序列的纯规则回放比对得分、回合与胜败。音频用例还在真实 WebAudio 输出路径、扬声器之前测量数字波形与静音，不把调用音频接口当成实际信号，也不声称已测得实体扬声器音量或主观音质。没有网络遥测、广告 API、外部素材或自动发布功能。

### Signed H5 campaigns

`validateCampaign({schemaVersion:1,title,levels:[{id,blueprint}, …]})` requires
three to six sequential, independently authored levels from one rule family.
IDs and configurations must be distinct; a title or seed change alone is not
a new level. `compileCampaign(source,{signingKey})` produces the same three
self-contained H5 files as `compileBlueprint`. The Ed25519 manifest signs their
exact bytes, the launch blueprint, the campaign source hash, the ordered level
IDs and individual blueprint hashes, and `adMode: 'none'`. The game makes no
external requests, takes no payments, and displays no ads.

`campaignExample()` is the authored three-stage route campaign **岔路信使 · 三段航线**.
Play through the three distinct authored seeds. The clean first run is won by
observing obstacles and budgeting power. A successful level earns two in-game
coins. After the first clear the player may spend three on a rechargeable
shield and three on an independent booster. A shielded route can deliver
through a blocked direct path; a spent booster replenishes up to four energy
once per level. Other supported families substitute their own rules-based
effects (hazard protection and repair, cancelled blocked move and position
rewind, or recall protection and a next-color hint).

Run settlement and purchases are saved to browser storage per exact campaign
source and seed. Reload resumes from the last settled result, not from a
partially played level. Starting from an empty browser context makes a clean
save. `simulateCampaign(source,{inputs,seed?})` always starts from a clean save,
never trusts a browser save, and reports deterministic transitions. The optional
seed overrides every authored level only for the separate diagnostic run.

```sh
node --test packages/blueprint-engine/*.test.mjs
FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/blueprint-engine/browser-campaign-smoke.mjs
```

The browser smoke serves only the exact signed files, uses touch controls,
checks the first clear, both purchases and reload persistence, compares the
same fixed first-level route with and without growth, and completes a second
run. It certifies neither market performance nor human behavior.

### Player presentation checks

The signed player follows the browser's light/dark and reduced-motion settings.
Game choices show their independent keyboard shortcuts without favouring an
answer. The progress strip and save note distinguish the current level from
cleared levels and a clean campaign from a settled run. Rules and audio remain
separate from presentation; rebuilding after any UI change creates a different
signed build digest and does not amend already released files.

```sh
FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/blueprint-engine/browser-layout-smoke.mjs
```

Optionally set `FACTORY_H5_SCREENSHOTS` to a local output directory. The smoke
checks real signed bytes at 320, 390, 768, 1280 and 1440 px, 200% CSS zoom, both
color schemes, focus, mobile hit targets, contrast and the seed error/recovery
path. Use `browser-smoke.mjs`, `browser-campaign-smoke.mjs` and
`browser-audio-smoke.mjs` for full play, progression and audio regressions.
