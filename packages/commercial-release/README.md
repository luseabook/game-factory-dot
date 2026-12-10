# 独立放行证据账本

本模块记录和判断放行授权，不执行部署、渠道提交、出账、用户接纳或合规签约。没有可信配置时外部动作保持关闭；原有记录可以按权限查看和撤回。运转中的系统还须在执行相应动作时调用 `isReleaseAllowed`，不能只看历史批准徽章或前端按钮。

| 放行范围 | 匹配该目标的独立证据 |
| --- | --- |
| `INTERNAL_H5` | 权威成品终评和当前版本的生产批准；不能使用原型批准，不要求外部证据 |
| `DOUYIN` | `ARTWORK_RIGHTS`、`DEVICE_DOUYIN` |
| `EXTERNAL_TENANT` | `ARTWORK_RIGHTS`、`EXTERNAL_EXECUTION` |
| `MARKETPLACE` | `ARTWORK_RIGHTS`、`PROVIDER_SETTLEMENT`；另须当前挂牌批准且该构建终评分至少 85 |

每份证据精确绑定租户、项目、所有权代次、版本、构建摘要、质量规则/裁决和生产批准，另带证据用途、明确接收目标、来源引用、独立 SHA-256、来源身份、记录时间和有效期。给某个 App、机构或执行池核发的凭据，不能跨目标复用。提交方提供引用和摘要，只有来自指定可信记录的匹配凭据才被收录。浏览器/模拟夹具不是渠道真机、授权合约、执行池认证或资金回执。

## 集成

在控制面启用 SQLite 外键约束并调用 `install(db)`，令同步的 `handle(ctx,action,body)` 和最终使用放行的操作共享权威事务、验证及幂等边界。上下文：
- `ctx.resolveProject(projectId)` 提供当前权威项目、租户归属、代次、构建及批准；不得用客户端投影代替。
- `ctx.release.enabled` 默认不是 true；对于外部范围，`ctx.release.allowScope(binding,db)` 还要明确准许对应版本、范围和目标。
- `ctx.release.verifyEvidence(input,actor,db)` 对输入的全部绑定、用途、目标、引用和摘要做权威核验，成功返回包含相同字段的对象以及 `verified:true`、`issuerId`、`observedAt`、`validUntil`（毫秒）和可选 `authorityRef`。控制面会在批准和实际使用时重新核验；换来源身份或失效不得沿用批准。
- 跨租户审计需显式注入范围授权 `ctx.release.canAudit(actor,record,db)`；普通审计角色无默认跨租户权限。
- 不把供应商合同、证件、私人录制、真实机构签名密钥或设备原始私人资料填进 `reference` / `authorityRef`。用获权证据库的最小不透明引用。

### 操作

| 操作 | 请求 |
| --- | --- |
| `release.recordEvidence` | `projectId, versionId, buildSha256, kind, destination, reference, digest` |
| `release.propose` | `projectId, versionId, buildSha256, scope, destination, evidenceIds` |
| `release.approve` / `release.revoke` | `releaseId, revision, reason` |
| `release.revokeEvidence` | `evidenceId, reason` |
| `release.status` / `release.list` | `releaseId` / `projectId` |

由一个操作员提请、独立复核人和负责人分别批准；建设人员、提请人、证据方/记录人或上一审批人不能兼任。当前版本或所有权改变、任一证据失效/撤销或目标失去授权时，历史 `APPROVED` 仍可核查，但实时 `eligible` 立刻变 false。审批没有替实体客户开通，也没有真的部署。

`node --test packages/commercial-release/index.test.mjs` 使用测试内存数据库、合成权威记录和固定时钟验证闭锁，不使用真实平台、跑池或供应商。
