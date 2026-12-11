# 交易橱窗与买方私有试玩

与创作者内部预览分开。允许经许可的内置 `switchlane-v1`，以及与当前挂牌、发行、拥有者代次、签名包/提升包严格绑定的 `blueprint-h5-v1`。控制面只在可信规则库中验证有限状态与动作，不加载卖家的脚本或浏览器；隔离执行器负责画面。浏览器不接收工程、原始素材、静态试玩包、完整数值表、真实名或内部轨迹。公共高光与买方互动的权限和回执完全独立。

## 公共高光

`buyerpreview.publish_clip` 接收 `{listingId,licenseRef}`；仅当前挂牌卖方所有者、当期 ACTIVE 版本和公开展示许可均被控制面核实时，创建不可变的一次播放 **12 秒 APNG**。48 帧每帧 250 ms，只有图片。内置构建用自己的玩法画面；签名蓝图或提升包必须有本构建的可信隔离画面凭据，**不替换成 Switchlane 截图或程序生成占位图**。`buyerpreview.clip` 只读 `{listingId}`，匿名返回 APNG 字节与分辨率、时长、帧数和字节摘要。服务端可将其输出为 `image/apng`。撤牌、换主、换构建、制品范围变化或撤回许可后必须重新核验，旧数据不再可读；录屏或平台已发送的字节不能收回。

## 买方私有预览

| 动作 | 输入 / 行为 |
| --- | --- |
| `buyerpreview.open` | `{listingId,requestId,proofRef}`；验证身份及绑定本构建的买方资格后，原子占本租户当日次数并排队。同键同请求返回同会话。 |
| `buyerpreview.attach` | `{sessionId}`；仅在专用隔离节点的健康证明和槽位都已核验、同时有已注册渲染/清理代理时开始或恢复。没有合格池或槽位继续等待，绝不退回控制面或现有业务机执行。 |
| `buyerpreview.frame` | `{sessionId}`；本次受信隔离帧签名回执已被 broker 核验时才传出洗净的 854×480 PNG、SHA-256 与顺序。没有帧仍待机，不能靠轮询透出源码。 |
| `buyerpreview.input` | `{sessionId,seq,action}`；Switchlane 用 `DIRECT / BANK / RESET`。签名构建在收到当前状态的已核验私有帧后，返回 `session.inputActions`，包含受信玩法当前可用的大写动作及 `RESET`。仅接受下一序号，限速并记录受控输入；每一步都须等隔离池返回新的可信帧才可继续。 |
| `buyerpreview.status` / `pause` / `close` | `{sessionId}`；只读自己的私有会话，暂停不消耗净时长，槽在收到可信清理回执后才真正复用。 |

同租户按北京时间自然日最多占 5 次，无押金或实收路径。排队取消/到期以及有正面凭据的技术失败，按原日退回一次；等待帧、不可验证或迟到的回执不能擅自判失败。45 秒为连续成功交互帧之间的净时长，断线不占净时长；另有 90 秒排队和 5 分钟总墙钟上限。帧需求最多 24 次/秒；上限不是实测 FPS。容量含仍在等待清理的作业，最多实例 4、租户 1，另受节点证明限制。签出后的清理不确认时，保持 DRAINING，不伪造回执也不释放槽。

## 可信协调器接口

- `resolveBuyerPreview({listingId,actor,purpose,proofRef})` 返回可信公开/私有范围：`{listingId,sellerTenantId,versionId,buildSha256,ownerEpoch,state,licensed,licenseSha256,eligible,kernel}`。`purpose` 为 `publish / clip / buyer`。只接受 ACTIVE；匿名读取 `actor:null`。签名蓝图另需 `preview:{verified:true,artifactId,artifactSha256,blueprintSha256,rulesetId,blueprint}`，仅在可信 resolver 核实当前签名包或提升包及其权属后传入。模块重算纯数据蓝图摘要并钉住完整绑定。不得把这些私有配置放进公开响应。
- `resolveBuyerPool({listing,sessionId,actor,poolId?,attestationSha256?})` 返回已核验 `{poolId,attestationSha256,expiresAt,healthy:true,dedicated:true,isolated:true,capacity}`。正在运行的请求必须与开场时固定的专用池及证明相同。
- `prepareBuyerFrame(ctx,{sessionId})` 是仅可信协调器使用的只读函数，导出已绑会话、隔离证明、发行版本、代次、帧号、输入和画面时刻的请求摘要；不作为浏览器 API。协调器可在 SQLite 事务外验证 worker 的签名并将精确结果交给 `resolveIsolatedBuyerFrame(request)`。只有匹配请求摘要且内容摘要通过的 `VERIFIED` 响应可传给买方；`TECHNICAL_FAILURE` 必须是匹配请求的权威终态。模块绝不在本进程绘制买方帧作兜底。
- 签名蓝图帧请求使用排序 JSON 哈希，包含 `artifactId / artifactSha256 / blueprintSha256 / previewBindingSha256 / rulesetId / seed / inputs / inputSequence / playStateSha256`。执行器必须按隔离范围获取这个确切作品（提升包不可退回母包），在隔离浏览器启动并重放有限动作后返回绑定请求的签名 PNG。不给渲染请求附源码、预览浏览器不接收重放轨迹。帧重解码并重新编码 RGB，去掉 PNG/Zlib 容器多余数据。
- 可选 `resolveBuyerPreviewClip(scope)` 仅对有独立隔离签名回执的实际画面启用。范围为 `{listingId,artifactSha256,buildSha256,versionId,ownerEpoch,licenseSha256}`，返回值为 `{verified:true,...scope,durationMs:12000,width:854,height:480,frames:[{bytes,sha256},…]}`。48 张 RGB PNG 每张至多 256 KiB，总输入至多 8 MiB；核对逐帧摘要后重解码、重编码并打成一次播放 APNG。无可信 hook、签收范围不符或任何帧不合格均不开放公共高光。
- `prepareBuyerCleanup(ctx,{sessionId})` 是仅可信协调器使用的稳定清理请求，仅在 `DRAINING` 时返回会话、隔离证明、版本和代次绑定。`confirmBuyerCleanup({poolId,attestationSha256,sessionId,generation})` 不肯定时保持冻结。由已批准的独立执行设施提供终止/清理证明，不代理调用外部服务或仅信一个客户端布尔值。所有会话变更在控制面的单一写事务中提交。

无真实专用池、许可、买方资格、签名仲裁、设备或网络测量时，此功能只是在可信测试夹具下验证的预生产实现，不是正式外租户放行。画面接收与 APNG 的通用绑定测试使用明确的合成栅格夹具，不冒充真实隔离渲染。`node --test packages/commercial-buyer-preview/index.test.mjs` 可复测匿名动画、四类签名构建输入、净时长、额度回流、清理后复用和权属撤权。
