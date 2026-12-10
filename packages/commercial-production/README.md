# 内部生产工步 · Commercial Production

工作台的生产状态由 SQLite 维护。这个包不会调用模型、不运行租户代码、不会据客户端的一句“构建成功”登记构建，也不会把评委录入的证据当成浏览器自动采样结果。

## 服务端接入

`install(db)` 创建表、唯一约束和历史不可改写约束。`handle(ctx, action, body)` 为同步业务命令。上层以 `BEGIN IMMEDIATE` 包住整个命令、授权审计及幂等回执，成功后一起提交。上层必须在每次调用验证身份、租户和角色，不可直接把请求正文当作 `ctx.actor`。

- `ctx.actor`: 已鉴权的 `{tenantId,userId,role}`；`ctx.now` 使用可信服务端毫秒。
- `ctx.fail(code,message,status)`: 抛出业务错误。
- `ctx.resolveRunnerResult(jobId)`: 只返回已验证完成的结果，必须内含 `artifactBound: true`。租户、项目、版本、规则、整包哈希及证据哈希均须匹配；不能由调用者正文代填。可记录核实过的 `sourceCommit`；缺失时构建记录的这一字段为 null，不声称源提交已核验。
- `ctx.resolveBlueprintArtifact({artifactId,tenantId,projectId,versionId,candidateId,ownerEpoch,purpose})`: 读取可信编译工件，不执行请求内容。允许根服务用同等验证的 `resolveRunnerResult(artifactId)` 代替。必须返回 `SAFE_BLUEPRINT_COMPILE` 类型、成功状态、`artifactBound:true`、同作用域各 ID、`rulesetId`、`sourceDigest`、`buildSha256`、`evidenceSha256`、`compilerId`、`signatureKeyId`。仅允许已核实的自动事实： `automatedChecks {schemaValidated:true,artifactSignatureVerified:true,deterministicReplay:true}`。如另有真自动对照，单独提供 `proof` 与 `proofEvidenceSha256`。没有此证据就没有自动灰盒记录；编译可复现不证明策略成立。
- `lookupProject(db,projectId)` 是模块间可信查询，不得未经鉴权直接作为公开项目接口返回。转移入口 `transferProject(db, {projectId,fromTenantId,toTenantId,expectedOwnerEpoch,expectedRevision,versionId,buildSha256,orderId,now})` 只由已核对合同、支付和订单的交易模块在同一事务调用。它只换平台项目所属和授权代次，不证明法定权利转让或资金清分。

## 操作

读接口：`production.list {}` 返回本租户近 100 个项目和批次（含落选批次）；`production.get {projectId}` 返回本租户详情、版本和流水。转移之后不向新租户提供卖方的原始候选卡、账本或证据来源。

首条写命令：

- `production.intake`：签署人（owner/operator）提交 `{batchId,candidates,coderId}`；候选结构见 greenlight 包。签署人与责任程序员不是同一人。整个批次和筛选结果一次冻结；即使无胜者也不允许按同一批次重新提交。至多一个项目、一个固定入选者。

其余写命令均要求 `{projectId,revision,versionId}`，每条成功命令增加修订号。对一份候选的失败不去找同一批次的其他候选。

| 操作 | 授权及额外正文 | 结果 |
|---|---|---|
| `production.register_blueprint` | owner/operator 或责任 worker；`{artifactId}` | 只绑定此版本的可信蓝图，不推进灰盒、不发终评。版本只许绑一份 |
| `production.graybox` | 与程序员不同的 reviewer；附同包 `proof`，或已经单独采得并登记的 `{automatedEvidenceId}` | 比较至少两种局势的双固定与情境策略；通过至 `LEDGER_PENDING`，失败终止该批。自动证据也需要 reviewer 作决定 |
| `production.lock_ledger` | 与程序员不同的 reviewer；附 `ledger` | 一次冻结目标单位、源提交、规则和三局种子 |
| `production.register_build` | owner/operator 或责任 worker；可信已完成的 `{jobId}`，或同灰盒的已绑定蓝图 `{artifactId}` | 无可信结果就停在 `BUILD_PENDING` |
| `production.quality` | 不同于程序员、灰盒/账本签署人和构建经手人的 reviewer；`{buildSha256,rulesetId,assessment}` | 带证据裁决 `PASS`、`RETRY_INFRA`、`REWORK` 或 `KILL_QUALITY` |
| `production.decide` | owner；`{qualityId,buildSha256,rulesetId,decision,reason,subjectId?}` | `SELF_USE` 必须有主体；`LISTING` 要同版总分至少 85；或 `REWORK` / `KILL` |
| `production.start_rework` | owner/operator；`{changeNote}` | 新版本，保存旧裁决；重新走灰盒、制作人、构建及终评 |

`proof`：`{artifactSha256,reference,options:[choiceId1,choiceId2],scenarios:[{id,seed,initialSha256,controlsSha256,expected,fixed:[{choice,progress,evidenceSha256},{choice,progress,evidenceSha256}],adaptive:{choice,progress,evidenceSha256}},...]}`。两固定选项与情境输入用独立证据，进展是约定量尺下的整数。同一局势的情境策略应执行预期选项并复现该固定策略的终值；两种局势的优选项必须不同。

`ledger`：`{rulesetId,sourceCommit?,sourceDigest?,qualityScope?,objective,unit,coreLoop,reference,artifactSha256,mode,seeds:[{seed,scenario,initialSha256},...]}`。Git 源提交和蓝图规范摘要只能锁一种，蓝图的 SHA-256 不能当作 Git 提交。三局种子必须覆盖至少两个已验灰盒局势。完整规则的详细分项映射留在锁定的证据引用处。模式 `ORIGINAL` 或 `RESKIN`。蓝图默认 `INTERNAL_H5`，不要求或接受目标渠道合规断言，也不能批准挂牌；传统路径默认 `COMMERCIAL_REVIEW`，明确进入该范围也不等于已取得法律权利、实际渠道凭据或正式审核。

`assessment`：共用 `{kind,evidenceSha256,reference,reason}`。完整评分用 `SCORED`，另含 `scores {depth,juice,flow,visual}`、每个 `qualityGatesFor(ledger)` 的 `{pass,evidenceSha256}`、`metrics {idleWins,firstRewardSeconds,skillNetProgress:[3],randomNetProgress:[3]}`。换皮另须 `reskin_audit` 与 `metrics.reskin {codeJaccard,reusedMediaRatio,parentResidues}`。服务端重算分数和适用门槛，不能用总分掩盖单项不足。三局先算各策略平均净进展，再以 1 作随机策略分母下限。可独立复核的严重失败用 `DECISIVE_FAILURE` 并附 `failedGate`、`failureEvidenceSha256`；只发生采集故障时用 `INFRA_FAILURE`，不可一同填写分数或已知失败。终评分别引用机器编译事实和评委填写的证据，两者不互相代签。证据还需由评委按规则复核；数据库不生成真人记录、实际音频或第三方档案，`externalReleaseStatus` 始终为 `UNVERIFIED`。

三次连续采证失败后进入人工关注，不扣质量轮次；只有登记一个实际不同的整改构建才计完成一轮。两轮完成后仍失败则保留版本并停止生产。真实模型网关、实时租户构建执行、设备测量、外部渠道许可、政府登记或付费资金结算不是本模块已验证的能力。

```sh
node --test packages/commercial-production/index.test.mjs
```
