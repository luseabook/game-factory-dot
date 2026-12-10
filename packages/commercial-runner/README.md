# 商业工作节点队列

本地可验证的执行范围仅是**内置、独立可重放的折光航道灰盒探针**。SQLite 按租户记录节点、任务、租约和收条历史；外部租户代码、Unity 工程、任意命令、容器或虚机尚无受验证运行池，因此不入队。内置探针既不是浏览器/真人试玩，也不是通用编译证明。

## 操作约定

服务端构造 `ctx.actor`，按租户鉴权；请求正文不能选择身份。外层负责事务和幂等。可用 `ctx.verifyRunnerInput(input, actor)` 重新核对同租户的项目、版本与真实不可变构建；如果未配置这个回调，任务还是可重放的内部探针，但结果带 `artifactBound:false`，不能当构建证据。

| 身份 | 操作 | 参数 |
| --- | --- | --- |
| 工作室负责人 | `runner.register` | `{runnerId,workerUserId}` |
| 工作室负责人 | `runner.enqueue` | `{jobId, trust:"builtin", input:{kind:"graybox-probe", projectId, versionId, buildSha256, seed}}` |
| 工作节点 | `runner.claim` | `{runnerId}` |
| 工作节点 | `runner.renew` / `runner.complete` / `runner.retry` | 共同提供 `{runnerId,jobId,token,epoch,runnerEpoch,inputSha256}`，完成另加 `{result,resultSha256}`，重试可加 `{reason}` |
| 工作室负责人 | `runner.fence` | `{runnerId,disable?:true}`，提高节点代次，拒绝旧回执 |
| 工作室负责人 | `runner.list` / `runner.get` | 列表 `{}` / 详情 `{jobId}` |

每个节点同一时刻最多一个任务。租约 60 秒，含续约单次最长 180 秒；共三次尝试（首尝试和两次基础设施重试），超限为 `INFRA_FAILED`，不算质量失败。到期、重复、代次错位或输入不匹配的回执均不会推进。任务出队和完成验证固定输入摘要、实际返回内容的摘要，并重算内置探针。没有解释器、终端或任意代码执行入口。

## 运行一个真实本地工作节点

先配置并运行商业控制面，通过负责人注册一个 `worker` 主体并为其排一个内置任务。随后从仓库根目录：

```sh
# COMMERCIAL_WORKER_TOKEN 由受信的密钥环境传入，也可经 stdin 提供。
COMMERCIAL_PORT=4174 COMMERCIAL_RUNNER_ID=runner-1 node packages/commercial-runner/once.mjs
```

只允许访问 `127.0.0.1` 的商业 API；拒绝跳转。一次运行领取至多一个任务，并检查完成回执。没有任务显示 `{"worked":false}`，凭据和租约令牌不写入输出。

独立测试：`node --test packages/commercial-runner/index.test.mjs`。
