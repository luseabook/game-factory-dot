# 签名失败驱动的约束修复

这不是给模型一句「再改好一点」的建议，也不准把候选回放当作新验收。模块从现有独立 AutoQA 重新核验 Ed25519 采证，读取锁定的生产账本和同包签名蓝图，对有实质证据的失败只生成一次具体参数变更。规则、目标、输入、玩法类型、起始布局、种子和终评阈值不被重抽或替换。

| 可自动转换 | 必须由同包签名采证证明 | 固定变更 |
| --- | --- | --- |
| 路线选择 `route-choice` | 失败的技巧策略确实已到阻塞局势，资源不够合法绕行，直达未得到目标进展 | `startEnergy + 2`，不改目标、道路分布或最大能量，超界则不自动转换 |
| 推箱 `crate-push` | 失败的技巧策略用满原行动预算，最后可见若干步仍让待停靠箱子靠近目标 | `moveLimit + 2`，不移动墙、箱、玩家和目标，不越过本玩法上限 |

每次只把首选且唯一的转换跑一次原定 3 个种子 × `IDLE/RANDOM/SKILL`。至少有一个真正的技巧通关增量，不得牺牲现有技巧或随机通过、净进展或首个有效反馈；已有技巧区分度门槛不能从过线变成未过线。若旧构建已有未通过的门槛，完成路线修复也不会把该门槛视作已修好。代码没有尝试第二个参数步长、改音效指标脚本、挑种子、降低目标或修改评分输出。仅有低技巧区分度、视口、声音、采证异常或运行/重放失配，无合法机制转换时转人工。

## 版本与权属

- `repair.propose {projectId,versionId?,revision,runId}`：所有者或运营可以针对当前 `QUALITY_PENDING / REWORK_REQUIRED` 版本生成不可变候选。同一失败版本和捕获只有一次判定；每项目、租户、权属代次最多两个自动尝试，无改善也记入上限。旧证据不能与新包、换主后的租户或变更后的种子拼接。
- `repair.get {projectId,proposalId}` / `repair.list {projectId}`：只在本租户当前权属范围返回提案和实际谱系链接。输出的 `READY_FOR_NEW_REVIEW` 表示“可以带到下一版重新审查”，不表示质量通过。
- `validateRepairProposal(ctx,{projectId,proposalId,revision,versionId?})`：仅在原版独立评审已作出 `REWORK` 且绑定同一签名捕获时返回冻结候选。要求原项目仍在修订版、同权属、同包、未超原返工预算，旧版 `quality.autoQa` 的回执/证据摘要必须一致。
- `linkRepairVersion(ctx,{projectId,proposalId,versionId,artifactId?})`：协调器开新的 `GRAYBOX_PENDING` 质量整改子版本，用现有验证签名的编译器重编、登记该候选。只有父子关系、控制面实际注册的源摘要和新包一致且新旧包不同才记录成功。它和建版、编译、登记应由调用方的同一个写事务包裹；该函数不会修改生产项目。
- `lookupRepairSeeds(db,{tenantId,ownerEpoch,projectId,versionId})`：供锁定新账本及 AutoQA 新采证时绑定原来的实验种子。新版本必须重新采证、重新独立终评，不继承签名、人评结论、声音通过证明、发行或挂牌资格。

交付协调器注入 `ctx.resolveRepairBlueprint(binding)` 并用不可变已签名原件提供 `artifact` 与 `blueprint`。签名验真使用 `ctx.resolveAutoQaVerificationKey(keyId,binding)` 或已配置的 `ctx.autoQaVerificationKey`；没有权威验证即拒绝修复，不使用客户端附带报告。

测试：`node --test packages/commercial-repair/*.test.mjs`。规则结果由真实玩法引擎执行；SQLite、签名密钥、截图和 PCM 绑定测试是本地协议夹具，不冒充页面、真人或设备实测。
