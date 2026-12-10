# 商业美术资产与许可账本

这里只登记、验证和审批图片字节，不接入新生图供应商，也不执行资产或生成作业给出的代码。所有动作均绑定当前所属工作室、所有权代次、真正获批的生产版本、构建摘要、终评及生产批准。换包或换主不能借用旧清单。写入使用控制面的现有事务、角色与幂等边界。

## 资产输入

- `art.register`：`projectId, versionId, buildSha256, purpose, filename, sha256, rightsRef`，再二选一传 `base64`（原始 PNG 字节）或 `gatewayJobId`。变体 `ART_VARIANT` 还需 `anchorId`，其锚图 `ART_ANCHOR` 须属于同构建、双角色核准，并获依样制作许可。
- 图片限 2 MiB、2048×2048、非交错 PNG。验签名、分块、CRC、解压上限、像素行与文件摘要，拒绝尾随数据、文本/EXIF 等未批准的元数据及其他格式；文件名限安全 ASCII 符号与 `.png`。拒绝比未经授权重写或缩放后冒用原摘要更明确。
- 作业来源只能是同租户、同目的且已成功并通过结果摘要校验的网关作业。供应商输出须包含 `projectId, versionId, buildSha256, ownerEpoch, filename, sha256, base64`，也可套在 `asset` 中。完成作业不等于商用授权。
- `ctx.verifyArtRights(input,actor,db)` 提供外部可信权利依据。必须回显 `tenantId, ownerEpoch, projectId, versionId, buildSha256, rulesetId, qualityId, approvalId, purpose, filename, sha256, rightsRef, anchorId`，并给出 `verified:true, commercialUse:true, distribution:true, derivatives, licenseId, issuerId, holderId, evidenceSha256, validUntil, requiresAttribution` 及须署名时的 `attribution`。没有可信核验、已过期或不相符则拒绝。引用应使用受控证据库的编号；不得放入证件原件、供应商密钥或私密文件系统定位。

## 复核和封存

`art.review` 使用同一项目/版本/构建，加 `assetId, revision, decision:APPROVE|REJECT, reason`。需要独立的负责人和复核人，素材登记者、制作人、许可来源和上一次审查身份不得代签。两人均通过才是 `APPROVED`；驳回保留不可变证据。这里记录的是人工素材和权利复核，不声称算法能证明美术风格一致或商标权有效。

`art.manifest`（负责人）指定同一个项目/版本/构建和 `assetIds`，选一张锚图及同锚图变体。要求所有入选素材均已双签、字节和权利仍然匹配、文件名不冲突。封存的清单含每个素材的摘要、尺寸、来源、许可条款、署名要求及审查回执，摘要由规范化 JSON 计算。同一构建不能改清单。 `art.list` 返回素材元数据与当前清单，**不返回原始素材字节**。

控制面可通过 `resolveArtManifest(ctx,{projectId,versionId,buildSha256})` 重新验权、文件摘要和清单；失效返回 null，旧清单仍可审计。清单仅证明列出的素材字节、用途及授权已经核准；它本身不证明包内未登记的美术也有许可。对外放行仍需权威方核对构建实际素材覆盖与对应分发/转授条款，不能仅以清单存在放行。

`node --test packages/commercial-art/index.test.mjs` 仅用测试内存数据库、像素夹具和合成许可记录。不调用真实供应商。
