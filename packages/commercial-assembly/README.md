# 签名 H5 美术组装

在控制面调用 `install(db)`，通过事务内同步的 `assembly.build` 把一个**当前已批准的签名蓝图原包**与同版本的**双签、验权、摘要锁定的美术清单**组合成另一个真实、可启动的 H5 程序包。使用确定性 ZIP STORE，附 `assembly.manifest.json`、Ed25519 签名和 `LICENSES.json`。原始 PNG 字节不被切碎、图像再编码或替换；生成时只读取和校验，不运行图片或蓝图中的代码。

## 接口

- `assembly.build` 输入 `projectId, versionId, buildSha256, blueprintArtifactId, artManifestSha256, placements`；这里的 `buildSha256` 是**原构建**。一个原构建只能锁一次组装方案；同一方案重放返回相同记录。
- `placements` 每项 `{slot, assetId}`：`cover` 必须是该版本的唯一锚图；可选 `course, hazard, panel, player, target` 各至多一枚核准变体。所有封存素材必须精确地使用一次。组装时会核对来源、像素、逐项摘要、许可及复核；不允许漏用、替换、重复或添加清单外字节。
- `panel` 必须另外提供 `nineSlice:{top,right,bottom,left}`，都是正整数像素，且中心剩余宽高都大于 0；素材要能被依样加工。包内 CSS 用父图九宫格绘制面板，签名清单记录九个矩形边界。这里是可复核的**浏览器九宫格切片显示**，不是生成九张另外裁出的图。
- 封面实际出现在 H5 标题区；场景、玩家、目标和危险变体在相应 Canvas 玩法元素上绘制，原有形状/颜色信息不因插入图片而消失。授权要求的署名也出现在试玩页面与许可摘要。
- `assembly.list` / `assembly.get` 的共同参数仍为 `projectId,versionId,buildSha256`（原包）；`get` 可附 `assemblyId`。控制面可注入明确的 `authorizeAssemblyDownload(record,actor,db)` 权威回调；只有负责人且该回调核准时，`download:true` 才返回 ZIP 字节并记录 `PLAYABLE_PACKAGE_EXPORTED`。默认不返回包字节、不签公开链接。
- `resolveAssembly(ctx,{projectId,versionId,baseBuildSha256?,buildSha256?,assemblyId?})` 是受信的同租户内部校验器；这里的可选 `buildSha256` 指**新组装件**。它复核并重组同一源文件、权利与九宫格，再核对签名和归档摘要；失效即返回 null。需注入 `ctx.resolveProject`、`ctx.resolveAssemblyBlueprint(...)`（原包签名封装 `{base64,sha256}`）、`ctx.verifyArtRights`、独立固定的蓝图验签公钥及组装签名/验签密钥。

构建摘要覆盖所有实际玩法文件、生产美术、CSS 与署名材料；签名覆盖清单（包括每个可见槽位、原包与艺术清单的摘要、每个文件的摘要与长度）。附带 ZIP 摘要用于完整归档验收。同一可信输入、组装方案与签名密钥可逐字节重建。下载后解包，可在本地静态 HTTP 服务器打开 `index.html`。

**新摘要绝不继承原包审批。** 返回 `approvalInherited:false`、`releaseReady:false`。若要对外发行，须以这个实际可玩的新摘要重新触发质量、平台适配、权属覆盖、渠道及目标授权。此处只证明可启动 H5 组装，不含真实供应商接入、真实渠道验收或上线。

## 新版本复核

- 负责人调用 `production.promote_assembly`，提交原 `projectId,versionId,revision`、`assemblyId`、**组装后的** `buildSha256` 和 `changeNote`。每个组装只能提升一次；提升后的版本不能用来重复叠加美术提升。新版本保留规则设计和已登记的三组实验样本，但没有继承原质量结论、批准或发行权限。
- 受信采证器下载精确的已签名新包，须验证组装签名和绑定到新版本的提升签名；采证回执需要另一把密钥。新版本要求独立浏览器视觉和数字声音回环采证，再独立人工判定。声音采证不是设计审美或真机音质的证明。
- 关卡战役保留全部原始顺序、完整源摘要及逐关规范摘要；组装覆盖和归档签名都锁定这组关卡。单关回执、错序回执和原包回执不代替新版本采证。完整通过需要所有已签关卡的真实浏览轨迹与启动关的五段数字音频对照，不把数字回环当成全关卡真机实测。
- `assembly.get_promoted` 读取新版本绑定记录，只有新版本完成批准、受信下载白名单授权且原美术授权仍有效时，才可用 `download:true` 取出同一 ZIP。外部渠道、授权与上线仍由发行门禁分别判断。

## 复跑

- `node --test packages/commercial-assembly/index.test.mjs`：字节与签名、ZIP 可复现、六个槽位覆盖、九宫格、四类蓝图，以及越权、撤权和缺件。
- `node --test packages/commercial-assembly/promotion.test.mjs`：新版本绑定、拒绝原回执、独立审查、撤销和精确 ZIP 验权。
- `FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/commercial-assembly/browser-smoke.mjs`：真实 Playwright Chromium 移动视口试玩；观察网络收到全部素材、Canvas 实际绘制指定素材、面板应用九宫格并走到游戏结果。它使用测试像素和内存库，不是线上环境证明。
- `FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/commercial-assembly/promotion-browser-smoke.mjs`：按同一新包运行真正的浏览器采证流程；可选 `FACTORY_SCREENSHOTS` 保存一幅验证过的结束画面。环境需有 Playwright、Chromium、PulseAudio 和它的 PCM 工具；项目不依赖真实设备或线上渠道来运行这些测试。
- `FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/commercial-assembly/campaign-browser-smoke.mjs`：对提升后的同一实包验证三关、零广告、跨局成长和数字音频。可选 `FACTORY_SCREENSHOTS` 导出签名回执内的关卡和成长截图。终评与自用批准由测试身份模拟，不是玩家反馈、上市、发行或付款证据。
