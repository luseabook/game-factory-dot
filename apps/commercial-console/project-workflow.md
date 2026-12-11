# 商业工作台 · 项目流程

从「项目流程」进入。项目列表和详情取自当前登录租户；在右边切换当前或历史版本、生产进度、采证与终评、历史和放行。历史版本只读。快捷按钮只把服务端返回的绑定填入已有确认表单，不发送审批或替代独立评审。

「采证与终评」只列出与所选版本和构建逐项匹配的单关或战役回执。服务端保存的签名核验是信任来源；浏览器再次核对计划、清单和签名回执摘要，以及每个 PNG/PCM 文件的字节摘要，才会显示。音频通过 Web Audio 播放已签名的 48 kHz 单声道数字回路样本，不读仓库之外的 URL，不冒充实际真机或扬声器听感。离开项目、切换证据或退出身份会停止试听；不会把证据媒体或租户身份缓存到本地持久存储。

验证：

```sh
node --test apps/commercial-console/project-workflow.test.mjs
FACTORY_BROWSER_EXECUTABLE=/path/to/chromium \
FACTORY_PROJECT_WORKFLOW_AUDIO=1 \
node apps/commercial-console/project-workflow-browser-smoke.mjs
```

浏览器测试使用临时 SQLite、制造端和独立采集端各自的临时 Ed25519 密钥、真实本地 HTTP 与 Chromium。该环境不作外部发布或真实渠道验收。选用音频测试时需要 PulseAudio 数字采集命令；可选 `FACTORY_PROJECT_WORKFLOW_SCREENSHOT=/abs/path/evidence.png` 保存带可验证原件的真实界面截图。
