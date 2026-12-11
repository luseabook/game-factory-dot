# 创作工坊：私人试玩模板

三种入门模板直接使用仓库内置的确定性玩法引擎：

- **岔路信使**：选择省电的直路或绕过隔断，完成目标投递。
- **萤光航道**：横移收集光点，避开扰流。
- **回声灯序**：看清灯序，隐藏后依次复现。

模板允许编辑 1–40 字标题、三档难度及纸白/夜色/海雾主题。难度实际改变玩法参数，不是换标签；每个难度都有可过关的固定配置。种子、规则集 ID 和诊断设置不会呈现在试玩界面。试玩无广告、无联网资源、无计费、无外部账户要求。

`listTemplates()` 提供安全目录，`listTemplateOptions()` 提供选择项。服务端先用 `createTemplateDraft(templateId,{title,difficulty,theme})` 标准化并验证选项，保存 `{templateId,title,difficulty,theme}`。任何输入都不会被当作 JS、HTML、URL 或模板表达式执行。

服务端校验用户对当前草稿版本的访问权后，使用 `renderDraftFrame(selection)` 返回自包含 HTML，并设置返回的 `contentSecurityPolicy`、`Cache-Control: private,no-store`、`Referrer-Policy: no-referrer`、`X-Content-Type-Options: nosniff`。页面通过 `sandbox="allow-scripts"` 播放，不需要 `allow-same-origin`、资产凭证、回调或父窗口消息。

`buildTemplateDraft(selection)` 可生成三份离线调试文件并返回有确定性摘要的私有草稿清单。草稿没有生产签名、发布批准或商业证据。工坊播放与签名量产、审核、渠道提交、交付及收费完全独立。

```sh
node --test packages/studio-templates/index.test.mjs
FACTORY_BROWSER_EXECUTABLE=/path/to/chromium node packages/studio-templates/browser-smoke.mjs
```

浏览器检查对三个模板使用 320px 手机触控，真实完成胜利流程，确认同源父页面无法读取 iframe DOM，只发出首个受控 HTML 请求。可选 `FACTORY_STUDIO_SCREENSHOTS` 指定本地截图目录。
