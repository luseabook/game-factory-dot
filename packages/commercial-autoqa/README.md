# 商业产线技术验收 · AutoQA

在指定的已签名 H5 制品上，用 Chromium 触发实际开始/操作按钮。每个预登记种子都分别运行 **IDLE、RANDOM、SKILL**，每次使用干净的浏览器上下文和同样的初始界面；随机策略和技巧规则固定，技巧从可见状态出发，不调用游戏内部函数、不注入用户或测试身份，也不替游戏生成画面。服务器再用纯规则重放逐回合核对同一输入和显示结果。

**不是终审、实时用户研究、或正式渠道测试。** 移动端是 390×844 的 Chromium 触控模拟，不是真机。无输入只观测计划窗口；首奖是这次实测动作到首次可见目标进展的时间。两张实际 PNG 取自每一局的初始和结束，不是连续录像。音频可以另行锁定并采证。真人趣味、商业数据、真机帧率、跨会话成长、外部平台/法律依据一律留为未测或另行核验。自动化 PASS 只代表可提交独立评审。

## 运行链路

1. 生产项目绑定可信的当前蓝图制品，进入 `QUALITY_PENDING`。
2. `autoqa.create {projectId,versionId,buildSha256,rulesetId,artifactId,audioRequired?}`：创建不可改写的计划，种子只取服务端锁定账本；把响应的 `run.plan` 下载为 JSON。`ctx.requireAutoQaAudio===true` 可由部署方强制启用，重采不能取消原计划的声音要求。
3. 在受控同一执行环境中获取该工步确切的签名包，用授权的编译器公钥核对。用独立的 Ed25519 采证私钥签回执；私钥不发给工作台，也不从作业配置反向读取。
4. 运行下面命令。下载的签名包是原始 `{manifest,signature,files}` 信封，`files` 各值为规范 Base64。

```bash
FACTORY_BROWSER_EXECUTABLE=/approved/path/to/chromium \
  node packages/commercial-autoqa/capture.mjs \
  --plan plan.json --artifact signed-package.json \
  --artifact-key compiler-public.pem --capture-key capture-worker-private.pem \
  --out signed-receipt.json
```

5. `autoqa.submit {projectId,runId,receipt}`：服务器验证已固定采证公钥、签名、同租户/权属代次/项目/版本/制品/构建/规则、计划摘要、时间和每张 PNG 的真实字节摘要、帧结构。来自浏览器的上一阶段数据只许用于本作业；不能提供一个通过布尔值冒充签名证据。
6. `autoqa.get/list` 读取权威状态，`autoqa.evidence {projectId,runId}` 读取不可变回执及 PNG。平台可通过 `production.quality.autoQaRunId` 将自动指标绑定到同版本独立评审；机器结果不替代评委身份和必要的非自动证据。

## 声音因果与静音

若计划锁定声音，采集器会以认证的本机回环方式启动专用 PulseAudio null sink，并从它的 monitor 采实际 Chromium 渲染输出；不连接系统扬声器、不取麦克风、不读取游戏的声音事件计数。先由独立参考页面产生 440 Hz 音验证浏览器输出到采集链路，再用同一游戏包、种子和输入前缀分别实测成功奖励、无奖励输入、无输入以及开启静音后同一成功输入。前缀中的激活提示不纳入测量。

采集签名涵盖各次输入、可见前后状态、采样对齐点和五段 PCM（48 kHz、单声道、s16le）的字节摘要。服务器重算可听峰值、出现时延和频谱轮廓的方向，要求奖励提示与落空/失败提示可区分、空等不误触、静音不漏音。参考声未采到是采集故障，不是作品低分；参考通过后，缺奖励声、提示串音或静音泄漏均是有证据的整改项。五段数字输出不是用户设备的麦克风录音或物理扬声器证明，不能替代真机/听障易用性测试。

## 状态与整改

- `PASS_FOR_REVIEW`：规则与显示一致，三个同初态技巧样本都达成目标，净进展均值比达到 1.6，三局实际首奖均不晚于 10 秒，移动视口没有溢出。仍需独立评审。
- `REWORK_RECOMMENDED`：真浏览器的采证显示不满足技术门槛；保留原轨迹和证据。调用 `autoqa.rework {projectId,runId}` 读取具体失败、最先失配回合及修复建议。不得对当前失败版改种子刷分；由独立评委决定是否整改，整改必须创建新版本和不同构建。
- `RETRY_INFRA`／`NEEDS_ATTENTION`：已授权采集器证明浏览器/截图/采集故障，但没有可判质量数据。不能给作品赋零分。前两次可 `autoqa.retry {projectId,runId}` 重采，保留同构建和三个种子；第三次阻断等待人工。
- 机器分只用于诊断，独立于商业终评四维评分。均值比先求三局有符号均值，再以 1 作为随机分母下限；先扣同种子的正向无输入推进。

## Control-plane adapter

`install(db)`、`handle(ctx,action,body)` 同步。上层给 `ctx={db,actor,now,fail,resolveProject,resolveAutoQaInput,resolveAutoQaVerificationKey}`，将命令放进授权及幂等事务。`resolveAutoQaInput(binding)` 只从已经核验的制品和锁定账本读取 `{blueprint,seeds,sourceDigest}`；从 `production.lookupAutoQaLedger(db,projectId)` 可取当前预登记三个种子。`resolveAutoQaVerificationKey(keyId,binding)` 只返回此绑定的固定受信公钥；单一受控公钥可用 `ctx.autoQaVerificationKey`。可信内部 `lookupReport(db,runId)` 提供最终报告，不对外暴露跨租户记录。

```bash
node --test packages/commercial-autoqa/index.test.mjs
# 指定真正的本地浏览器运行可选的实包浏览器测试：
FACTORY_BROWSER_EXECUTABLE=/approved/path/to/chromium \
FACTORY_AUTOQA_FAMILIES=route-choice,dodge-collect,crate-push,sequence-memory \
node --test packages/commercial-autoqa/index.test.mjs
# 可选的原生 Chromium + 专用 PulseAudio 数字输出回归：
FACTORY_BROWSER_EXECUTABLE=/approved/path/to/chromium FACTORY_AUTOQA_AUDIO=1 \
node --test packages/commercial-autoqa/audio.test.mjs
```
