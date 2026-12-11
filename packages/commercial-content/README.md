# 制作输入 · 从已锁定提案到可编译关卡

制作方案固定到租户、提案、项目、版本和所有权代次。一份方案包含 **1–6 个可分别选取编译的关卡**，构建者也可选择把至少三个关卡一起编译为同一签名战役，每个关卡是一份可验证的结构化蓝图。相同规则与相同种子的换名不算新关卡；固定网格玩法更换种子也不算更换布局。没有程序脚本、任意媒体引用、自动外发或质量放行字段。

| 操作 | 所需身份和输入 |
| --- | --- |
| `content.prompt` | 负责人或操作员；`projectId, versionId, revision`；返回 `prompt, reference, bindingSha256, purpose:'CONCEPT', outbound:false`。仅生成最小提示词，不调用供应商。 |
| `content.register` | 负责人或操作员；`projectId, versionId, revision` 及且仅及 `plan` 或 `gatewayJobId`；以不可变记录注册一份制作方案。 |
| `content.list` | 租户内获权者；按 `projectId` 列当前版本方案。 |
| `content.get` | 租户内获权者；`projectId, contentPlanId`；读取冻结计划与关卡。 |

手工或供应商的 `plan` 都需包含这些确切字段：

```js
{
  schemaVersion: 1, candidateId, title, family, objective, decisionHypothesis,
  levels: [{ levelId, objective, blueprint }]
}
```

供应商链路接受具备有效授权及结果摘要的同租户 `CONCEPT` 作业。作业必须使用 `content.prompt` 返回的确切提示与引用；输出须为 `{format:'gf-structured-production-plan-v1',bindingSha256,plan}`。解析验证请求和结果的实际哈希、不同主体的批准、当前提案绑定与蓝图结构。不把未经验证的提交当第三方回执，不用执行模型返回的代码。

`resolveBuildInput(ctx,{projectId,versionId,contentPlanId,levelId})` 重新检查当前归属并解析返回具体关卡的结构化蓝图及其来源/方案摘要。签名编译仍由现有蓝图编译器完成。战役用 `blueprint.register {projectId,versionId,revision,contentPlanId,campaign:true}`，不传 `levelId`。战役签名绑定**整个顺序及每关摘要**，不是多个独立单关的拼接授权。同一版本只能编译一次。每个产物仍受版本不可变及独立的审核边界约束。

本模块的证据仅是**结构解析及固定策略可重放性**；不能证明市场机会、目标玩家偏好、渠道验收或已审批外发。测试使用本地 SQLite 和一个替代供应商响应，不会访问线上服务。复跑：`node --test packages/commercial-content/index.test.mjs`。
