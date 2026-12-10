# 交付授权、领取与材料清单

由商业工作台的服务端在 SQLite `BEGIN IMMEDIATE` 事务中调用。项目归属只认 `resolveProject` 当前快照，不接受客户端声明权属。构建、版本、所有权代次分别校验；同一构建摘要被再次用于另一版本也不会让旧授权复活。

| 命令 | 输入与行为 |
| --- | --- |
| `delivery.register` | 项目所有者提交 `projectId, buildSha256, kind, filename, sha256, base64`，可再传 `versionId` 作显式版本校验。完整工程必须带 `sourceSnapshotSha256`；节选还需 `sourceLineCount, sourceRanges:[{start,end}]`，位置以同一完整源码快照的全局行号计。接收真实字节，先验 SHA，再由服务器已核准的档案校验该类交付及其范围。缺权威校验不登记。 |
| `delivery.grant` | 项目所有者提交 `projectId, buildSha256, artifactId, recipientTenantId, recipientUserId, purpose[,ttlMs]`。先写持久审计，再建授权；同一租户不同用户的节选覆盖合计达到全源码时，拒绝降级发放。仅同租户发权，不能从订单界面模拟换主。 |
| `delivery.ticket` | 命名接收人本人出示 `grantId` 后领取有效期不超过 5 分钟的凭证；新凭证使同授权旧票失效。数据库只存票的摘要。 |
| `delivery.redeem` | 命名接收人本人提交 `token`，重新核对角色会话、接收者、当前版本、包签名摘要、权属代次及交易冻结。核对实际字节摘要，再一次性标记使用并保存领取审计。返回实际字节，不创建公开下载链接。本次响应失败会消耗票，不能靠重放取回字节。 |
| `delivery.list` / `delivery.revoke` | 查看当前版本的最小授权摘要（所有者/审计员看本租户的范围，其他用户只看自己的授权）；所有者以 `grantId,reason` 吊销。撤回不能收回已交付字节，不删除历史。 |
| `materials.register` / `materials.prepare` / `materials.list` | 所有者或运营可用 `type` + 同版本真实文件内容登记非源代码输入；源码节选只能走已核验交付档案。准备命令接收同版本的 `inputs:[{type,artifactId}]`，生成带材料摘要和缺项的不可变检查单。即使齐套也只标“待人工复核”；并不自动签发、登记、报送、受理或声称上传文件确为实机截图。 |

交付用途：`FULL_PROJECT` 支持 `OWNER_EXPORT`、`AUTHORIZED_BUILD`、`AUTHORIZED_HANDOFF`；`PLAYABLE_PACKAGE` 支持 `INTERNAL_REVIEW`、`OWNER_EXPORT`、`AUTHORIZED_HANDOFF`；`SOURCE_EXCERPT` 支持 `SUBMISSION_PREP`、`INTERNAL_REVIEW`。已发行和待核查的跨租户、签约交割后交给买方的范围必须另由权威订单桥声明，不能靠请求参数放行。材料的现有实现是清单和私有文件留档，不是正规申请渠道或最终材料审查。

`deliveryHistory` 保留到目前为止全部成功授权的水位和分类计数，未领取、逾期、吊销不从历史扣除。交易方需要将它和外部授权记录共同核对；该函数不证明平台外从未交付。正在挂牌或锁单的谱系由 `assertDeliveryAllowed` 在同一写事务内冻结。`ticket` / `redeem` 是敏感响应，不得写入通用幂等回执、通知、浏览器本地持久区或明文日志。

当前属于失效闭锁的预生产方案，单件内容上限 2 MiB。真实大包需经过独立授权对象存储接入，并继续遵守同一版本、摘要、用途、撤权和审计规则。
