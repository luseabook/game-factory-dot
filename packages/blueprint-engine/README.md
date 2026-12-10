# 蓝图编译器 · 两类原生 H5 灰盒

用严格 JSON 参数生成真正可玩的静态包。**蓝图不是脚本设计语言**：不能添加代码、表达式、文件名、模块、外部链接、资源、JS 回调或任意绘制指令。编译器只读取仓库内的可信模板和规则文件，可产出可复玩、可验签的独立 HTML/CSS/JS 文件，不依赖构建中下载 npm 包。

## 蓝图契约

顶层字段恰好为 `schemaVersion:1`、`id`、`title`、`family`、`seed`（无符号 32 位整数）与 `rules`。ID 只接受 3–40 个小写 ASCII 字母、数字或短横线且首字为字母；标题 1–40 个纯文本字符。

| 类别 | 所有规则参数 | 玩法 |
| --- | --- | --- |
| `dodge-collect` | `lanes`: 3–5；`turns`: 6–20；`lives`: 1–4；`target`: 1–turns | 每回合移动一条航道、保持或回撤，避开扰流并收集可见光点；碰撞耗完整度，收集不足或耗尽完整度则失败。 |
| `route-choice` | `rounds`: 4–12；`startEnergy`: 4–16；`maxEnergy`: startEnergy–24；`target`: 1–rounds；`obstacleRate`: 20–80 | 直达省电，但有隔断时必须考虑较贵的绕行；每回合回充，是否预留能量关系到后续投递。首两回合固定呈现两种局势，其余按规则种子生成。 |

两类的胜败都由实际操作、局势和状态算出，不凭文案、按钮名称或展示分数假定结果。合成样例只是引擎/功能测试，**不构成市场调研、盲测、真实玩家使用或商业质量放行证据**。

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

## 测试

```sh
node --test packages/blueprint-engine/index.test.mjs
# 需要已有 Playwright 与可用 Chromium：
FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/blueprint-engine/browser-smoke.mjs
```

浏览器用例编译并验签两个不同的游戏，启动本地 HTTP 后在 Chromium 用触摸完成两局，再与同一初始状态和操作序列的纯规则回放比对得分、回合与胜败。没有网络遥测、广告 API、外部素材或自动发布功能。
