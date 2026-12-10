# 内部流化预览（预生产）

这是用于已验证折光航道构建的受控逐帧预览。控制面鉴权并确认同租户、同一作品版本、构建摘要及所有权代次后，服务器独立运行已登记的内置规则，再用 RGB 几何投影生成 PNG 帧。不会返回原始可玩包、工程、素材、源码、向量文件或内部轨迹。匿名会话标记只用于区分画面。功能不承诺防录屏。

从控制面安装本模块的 SQLite 表并在其 `BEGIN IMMEDIATE` 事务中调用 `handle(ctx, action, body)`。由控制面提供 `ctx.resolveProject` 与 `ctx.verifyStreamProject`，只认同包独立终评 `PASS` 及明确获权的确切内置构建；未提供权威检查则不开启。仅所有者、运营与评审用户可进入本租户内部预览。跨租户、公共试玩及交易流化没有因此获准。

| 动作 | 请求 | 响应 |
| --- | --- | --- |
| `stream.open` | `projectId, buildSha256[, versionId, scenario]`；局势 `A` 或 `B`，默认 `A` | `session`；为该用户开一个内部预览 |
| `stream.input` | `sessionId, seq, action`；依次从 1 开始，只接收 `DIRECT`、`BANK`、`RESET` | `session, result`；每步有服务器时钟限速 |
| `stream.frame` | `sessionId` | `session, frame, result`；`frame` 为 854×480 的 PNG 字节、编码、帧序及摘要，结束时为 `null` |
| `stream.status` / `stream.close` | `sessionId` | `session, result`；关闭可安全重放，无重复关停审计 |

单会话从建立起 **45 秒墙钟时间**，每人 1 位、每租户 2 位、实例共 4 位，每租户按北京时间自然日最多启动 5 次。无资源时明确返回容量限制；无收费、押金或占券。断线不传新帧，仍按墙钟到期，不保留交互净时长。状态查询和新请求清理过期会话；关闭、到期、撤权都释放槽。PNG 请求上限 24 次/秒，不把上限当成实测帧率；客户端推荐每 100–125ms 拉一帧并在离开画面时停轮询。帧与状态不写通用回执，不缓存或外发。审计记录开关场、受控输入与版本权属，不存原始像素。

测试：`node --test packages/commercial-stream/index.test.mjs`。验证实际 PNG 的解压尺寸与图像变化、两种输入的规则结果、会话限额、跨用户拒绝和权属变更撤权。这不是生产 RTC/音视频服务，也不是外租户专用执行池或手机真机延迟验收。
