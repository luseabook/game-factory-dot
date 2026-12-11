# 受控工作室开户和成员管理

工作台可以接受**运营方核验的单次开户码**，或接受**现任负责人签发给已核验成员的单次加入码**。服务不会开放匿名注册、收集登录密码、发邮件、把账号注册到第三方，或声明已核验现实主体。工作室标识、主体标识、角色和显示名称均来自服务端有权记录，而非匿名请求。静态账号与现有 OIDC 绑定保持原来的认证方式，不能借此修改任何旧租户成员。

## 运营配置

- 默认关闭。依赖部署方在独立权限下配置 `authority.tenants.enabled: true`。生产 TLS 边缘只向同来源请求提供 `POST /commercial/enroll`，后端强制小 JSON、入口限流、不缓存、无跨来源。不要直接将回环后端暴露到不可信网络。
- 运营方完成外部身份与拟开工作室核验后，在 `authority.tenants.workspaces` 中添加 `{enrollmentId, tenantId, ownerUserId, workspaceName, codeSha256, validUntil, approved:true}`。`tenantId` 须未使用；已配置静态 / OIDC 租户以及拥有旧项目、订单记录的租户不能通过此路径接管。服务只接受 `gfr_` 加 32 随机字节的无填充 base64url 码。配置只保存全码的 SHA-256；用独立安全渠道把原码交给拟开户负责人。有效期以 Unix 毫秒写入，距核销不超过七天，可额外指定 `validAfter`。没有任何可用的内置开户码或默认账号。
- 新负责人登录后能生成带 `gfi_` 前缀的一次性成员邀请；成员角色可为制作运营、评审、执行节点、买方或审计。只有明确启用 `authority.tenants.allowOwnerDelegation: true` 时，才能邀请另一位负责人；不会通过通用成员操作把旧账号直接提为负责人。支付机构身份不能自助创建。成员账户只属于邀请时锁定的工作室；首位负责人和成员不能自行切换租户。
- 如确需恢复因令牌遗失或到期失去访问的**现任负责人**，运营方可独立核验后显式开启 `allowOwnerRecovery: true`，添加 `recoveries` 条目 `{recoveryId,tenantId,userId,codeSha256,validUntil,approved:true}`。同样通过单次 `gfr_` 码领取；只恢复指定的现役负责人，撤销该成员旧的当前和待确认令牌，不复活移除的成员或扩大权限。

## 使用与安全边界

- 控制台的「受控注册与接受邀请」只在服务端明确开放时出现。接受后仅显示一次生成的 `gft_…` 访问凭据；显示或复制由用户主动操作，务必先安全保存。受控账号的工作台不把其令牌放入会话或浏览器长期存储；刷新后需要重新输入。列表、审计、重复请求和 URL 不返回已发邀请码或令牌明文。
- 默认访问有效期 30 天。持有人可获取一次只用于确认轮换的新令牌，15 分钟内确认后才启用，同时撤销旧令牌；放弃或响应丢失而未确认时，旧令牌不受影响。已启用新令牌但确认响应丢失，可用这枚新令牌核实个人会话。撤销成员立即撤销其所有令牌并取消其未使用邀请；禁止复用移除过的成员标识。
- 负责人可查询同租户成员、撤销未使用邀请、以修订号变更成员角色或移除成员。不得移除或降权最后一位持有有效凭据的负责人。审计员可读同租户的安全事件元数据，但不能管理名单。审计不附带令牌、邀请码、摘要或投递信息。
- `install(db)` 之后，认证用 `isManagedAuthorization` / `authenticate`，开户用 `enroll`，其余为 `tenants.me/list/audit/invite/cancel_invite/update_member/rotate_access/confirm_access`。开户与写操作必须在即时事务中处理。动态 pending bearer 只有确认轮换权限。需要授权交付的身份应逐次调用 `isActiveRecipient`，不要缓存成员权限。签发和领取秘密的动作不能写入通用结果重放表。

`node --test packages/commercial-tenants/index.test.mjs apps/commercial-console/tenants.test.mjs` 验证默认关闭、单次消费、跨租户、角色、撤销、轮换、恢复和不缓存传输。使用的是一次性测试材料，未开通任何现实账号，也未发送邀请。
