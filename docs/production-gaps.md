# 商业版开发与上线验收

本仓库可在预生产环境演练下列流程。测试账号、模拟机构、浏览器设备仿真及样例素材不能用于正式放行。

| 环节 | 代码与操作入口 | 仍须另验 |
| --- | --- | --- |
| 从立项到可玩 H5 | `content.prompt/register` 绑定已冻结的候选；人工或已验生成网关结果可填写一至六个关卡。用 `blueprint.register` 指定 `contentPlanId` 和 `levelId`，编译并签名。玩法包括避障收集、路线选择、推箱子和顺序记忆。 | 不是任意脚本、任意玩法生成器；关卡逐一制包。市场吸引力由真实玩家验证。 |
| 采证与整改 | `autoqa.create` 锁定当前签名包和账本的三个种子；独立浏览器工作者执行静置、随机和技巧对照。签名回执可复读，技术问题可生成整改清单，设施故障只可有限重采。 `production.quality.autoQaRunId` 绑定终评。 | 不测真机音画、音频因果、长期留存；整改需经独立审核后创建新版本，不会自动改作品或代签。 |
| 真实美术入包 | `assembly.build` 逐个验证素材覆盖、原始字节、授权与双人审核；画布和界面直接使用已批准 PNG，输出带独立摘要的签名 ZIP。 `assembly.get` 可查元数据；下载还必须有精确的 `assemblyExports` 放行。 | 组装包不会继承原包的质量与发布审批；还没自动重新进入生产版本，需要把新包当新版本验收。样例权利不能替代真实素材合同。 |
| 隔离和运维 | 配置独立 OIDC 发行方及服务端身份绑定、受信的 Firecracker/Kata 执行池及作业证明、HTTPS 边缘入口、SQLite 校验备份和离线恢复。 `ops.summary` 提供租户内工作量。 | 代码只验证合法池/结果并调用受控端点，不部署执行池、生产身份、监控设施或容量。 |
| 买家试玩 | 受权挂牌可发布 12 秒无源码 APNG；获授权的买家会话可使用独立池的交互帧。净游玩时间最多 45 秒，断网停表，限额和异常退回去重；节点必须证明清理后才能重新分配。 | 需隔离端点、真实授权和权利证明；未验证公网延迟、持续帧率和容量，不是 WebRTC 服务。 |
| 抖音与机构支付 | 抖音原生包可声明启用版本化存档、主动触发的激励广告提示、用户授权后的最小埋点；默认全关。Stripe 桥接付款意向、退款、卖家转账、对账及严格校验的签名回执。 | 需要授权 AppID、广告位和真机测试；真实支付确认、平台分账、质保托管/释放仍需契约和机构验收。没有测试夹具权利被当作商业资质。 |

## 本地及预生产步骤

- Node.js 24+。 `npm test` 跑规则、HTTP、数据隔离和伪机构测试。安装可用的 Playwright，配置 `FACTORY_BROWSER_EXECUTABLE` 后，用 `FACTORY_AUTOQA_FAMILIES=route-choice,dodge-collect,crate-push,sequence-memory npm test` 额外跑真实浏览器采证。
- `npm run init:blueprints` 建 Ed25519 编译器密钥；`FACTORY_BLUEPRINT_KEY_FILE` 指向专用私钥。分开保管编译器和独立采证私钥。按 [AutoQA 指南](../packages/commercial-autoqa/README.md) 获取和提交回执：如需 API 取包，配置 `autoQaWorkerExports` 精确绑定已授权的 `userId/tenantId/runId/projectId/versionId/buildSha256` 和到期时间，再给指定 worker 使用 `autoqa.worker_input`。此入口不是交付渠道。
- 预览、隔离、市场和正式 Stripe 均默认不启用。将池的令牌/凭证及签名私钥放在部署机的秘密存储，禁止写入 Git。调试时只使用隔离的本地测试库与夹具。
- `node scripts/commercial-backup.mjs` 查看备份和离线恢复参数。恢复生成独立文件，不覆盖活动数据库；正式恢复仍须演练并重新核对外部账。
- 可选发布边缘：`node scripts/commercial-tls-edge.mjs`。仅信任配置的 HTTPS Origin 与回环后台；由运营配置证书、限流、鉴权及网络边界。支付回调需边缘及后台都显式开启 `FACTORY_STRIPE_WEBHOOK_ENABLED=operator-reviewed`。
- Stripe 支付步骤与模式约束见 [适配器指南](../packages/payment-provider/README.md)。桥接 CLI 需 `FACTORY_STRIPE_BRIDGE_ENABLED=operator-reviewed`，只处理当前冻结机构指令；请求超时或崩溃先人工对账，不盲目重发。 `reconcile` 只读状态；只有合法签名回调能更新对应市场账本。真实买家付款仍应走授权的机构收银确认。
