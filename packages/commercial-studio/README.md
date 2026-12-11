# 入门工作室服务端

这是独立的**内部试玩工作流**：受控进入、挑选已审模板、创建自己的草稿、在隔离框中试玩、给同一个版本记一条反馈。模板预览不会创建草稿。没有默认作品、正式生产、挂牌、付款、渠道发布或外部分享接口。

## 开启和重新进入

- 默认关闭。仅在本地后端配置 `authority.studioEnabled: true` 和 `authority.tenants.enabled: true` 后，根路径 `/` 才转到 `/studio/`。`/commercial/` 和既有商业认证保持独立。这次不启用公开 TLS 路由或部署。
- 新工作室通过原有运营方核验的 `tenants.workspaces` 配置接受 `gfr_` 开户码；已被负责人邀请的成员可使用 `gfi_` 加入码。两类码遵守既有单次消费、角色、过期和历史租户保留规则。Studio 不接收商业负责人恢复码，不向浏览器发行商业 bearer，也不会把已有凭据转为 Studio 会话。
- 退出或失效后，运营方可核验现有身份，另在 `authority.studioAccessLinks` 中开一个**仅 Studio** 的重入码。每项是 `{id, tenantId, userId, memberEpoch, codeSha256, validUntil, approved:true}`，可附 `validAfter`。`gfsr_` 后接 32 随机字节的无填充 base64url；配置保存整码的 SHA-256，并记录当前活动成员的 `memberEpoch`，不保存明文。`validUntil` 为 Unix 毫秒，距核销不超过七天。一次性使用，不改变现有成员、角色或商业凭据。未提供自助重置、外部 SSO 或公开注册。
- 访问通过 `gf_studio_session` 独立 cookie。它具备 `Secure; HttpOnly; SameSite=Strict; Path=/studio/`，14 天绝对期限，服务器保存哈希。退出立即撤销旧会话，每次读写都重新验证受控成员是否仍有效、其角色和 epoch 是否一致。URL、JSON 回执、通用审计和浏览器存储均不携带会话秘密。写请求必须同来源；保护接口拒绝跨来源、后端强制小 JSON、无缓存，沿用入口的开通限流。

活动负责人和制作运营可创建草稿；负责人、制作运营和评审可记反馈；工作室执行节点和审计员只能在本租户内查看/试玩。独立买家和支付机构角色不能通过此入口注册或进入。

## 当前接口

| 路径 | 用途 |
| --- | --- |
| `POST /studio/api/session` `{inviteCode}` | 原子核销并返回工作室/角色信息，通过 cookie 建立会话 |
| `GET /studio/api/session` / `DELETE /studio/api/session` | 读当前会话 / 撤销并清除 cookie |
| `GET /studio/api/templates` / `GET /studio/api/templates/:id/play` | 读取精选模板 / 用固定默认值临时试玩 |
| `GET /studio/api/drafts` / `POST /studio/api/drafts` `{templateId,title?,difficulty?,theme?}` | 列出本租户草稿 / 冻结实际可玩的第一版 |
| `GET /studio/api/drafts/:id` / `GET /studio/api/drafts/:id/play` | 读同租户版本和反馈 / 读取不可变的同版本试玩字节 |
| `POST /studio/api/drafts/:id/feedback` `{versionId,comment,rating?}` | 可选 1–5 评分，非空文字，必须对应当前试玩版本 |

创建和反馈支持 `Idempotency-Key`；重试沿用原业务键，不重复落草稿或反馈。试玩是独立 HTML：只允许运行通过内容摘要锁定的固定脚本和样式，框架设为 `sandbox allow-scripts` 且不带 `allow-same-origin`，无额外资源请求、表单、付款或内嵌凭据。归档 SHA-256 是内部完整性记录，不是商业签名包或渠道验收。

运行 `node --test packages/commercial-studio/index.test.mjs packages/commercial-tenants/index.test.mjs` 验证真实 HTTP、版本/角色/租户隔离、受控重入和现有商业入口兼容性。测试中的账号、工作室、授权和作品均为临时合成数据。
