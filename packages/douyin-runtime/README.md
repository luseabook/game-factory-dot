# 原生抖音灰盒：折光航道

这个目录把灰盒的原生 JavaScript/Canvas 入口独立打成三个文件。不用 Unity、浏览器 DOM、npm 依赖或联网。

```sh
node packages/douyin-runtime/build.mjs --out ./scratch-douyin
node --test packages/douyin-runtime/runtime.test.mjs
```

输出目录须不存在或为空，避免覆盖别的项目。输出：

- `game.js`：规则源码取自 H5 使用的同一个 `packages/graybox/engine.mjs`，与抖音 Canvas 入口合并成自包含脚本。
- `game.json`：竖屏小游戏配置。
- `project.config.json`：最小 IDE 工程描述，**不含 AppID 或凭据**。由有权限的开发者在抖音开发者工具导入时选择真实 AppID。构建脚本不接受 AppID、广告 ID、密钥或上传参数。

命令输出逐文件 SHA-256、源码规则摘要、构建摘要及规则 ID；不要用这个构建摘要替代 H5 构建摘要。相同种子与同样的局势/动作共享规则，而浏览器与原生运行端各自需要验收。

## 能力与未验收项

Canvas 画出两个 A/B 局势；触摸按钮选同一路径时可复现 H5 的数值结果。支持不同像素密度、屏幕安全区、双指过滤、触点取消、后台暂停与回前台继续。测试使用模拟的 `tt` 宿主 API，并执行**实际生成出来的** `game.js`，核对可玩的流程与共享规则。没有模拟平台审核、广告回执、服务端试玩采证或渠道上线。

交付前需要开发者在抖音 IDE 导入具备授权的项目、检查画面和触点，分别在两端设备上玩完 A/B，并留存该抖音构建的启动、后台切换和规则对照记录。本包未接广告、支付或开放平台请求，不会制造成功回执，也不自动预览、上传、提审、发布。

官方依据：[原生小游戏开发指南](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/guide/dev-guide/bytedance-mini-game)、[Canvas](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/api/javascript-api/drawing/picture/tt-create-canvas)、[触摸结束](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/api/javascript-api/foundation/system/click-event/tt-on-touch-end)、[后台生命周期](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/develop/api/javascript-api/foundation/system/lifecycle/tt-on-hide)、[IDE 与真机流程](https://developer.open-douyin.com/docs/resource/zh-CN/mini-game/guide/minigame/develop/)。

## 可选原生平台能力

默认包不启用存档、广告或埋点。已授权测试构建可传入：

```bash
npm run build:douyin -- --out build/switchlane-test --platform-config /path/to/reviewed-options.json
```

配置只接受 `enableStorage`、`enableTelemetry`（布尔值）和 `adUnitId`（已授权公开广告位标识，不是密钥）。启用广告或埋点时需要启用存档。只在结算页点击才发起激励广告；完成后发放本地提示，不影响分数。授权宿主必须在用户同意后令 `GameGlobal.gfTelemetryConsent()` 返回 `true`，撤销后立即返回 `false`；未提供时不发送埋点。AppID 在授权开发者工具里选择，包不携带密钥。Canvas 模拟测试不等同抖音客户端真机验收。
