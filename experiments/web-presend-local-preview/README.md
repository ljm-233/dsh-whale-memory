# #28：只在 Web 里预览，不发送

这是一个独立、未发布的 RC.2 实验包，不属于默认鲸娘安装或 npm 包。它不是早先从工具回执显示气泡的草案实现，不读取工具结果、会话记录或原聊天输入框。
走 DSH RC.2 已声明的 session-scoped `conversation.input.dock` 公开列表扩展，只用宿主注入的会话 ID 做 React 实例的生命周期键。没有会话绑定或没有公开输入栏 dock 时不显示入口。未验证更早宿主版本，不回退到 DOM 选择器、私有接口或其他会话。

点「分条预览」，在单独的框里手输或粘贴你主动选中的文本；两个或三个非空片段之间，用独占一行的 `‹分条›`。显示「仅预览 · 未发送」，按原文字显示，不解释 HTML 或 Markdown。预览不会改主输入、写聊天历史、调用模型、创建工具或 QQ 发送；面板无发送按钮。取消、切换会话、刷新或卸载后清空，不缓存。试验不让 QQ 消息的「只预览」文本进入这个面板。

## 合成验收

- `node --test experiments/web-presend-local-preview/test-pure.mjs` 验证分隔、长度、控制字符、没有会话时不显示不同会话键、没有 slot 服务或 dock 时不注册。
- 设置 `WHALE_DSH_BIN`、`WHALE_CHROMIUM`，确保 Node 可解析 `playwright`，运行 `node experiments/web-presend-local-preview/test-web.mjs`。只安装到新建临时 RC.2 profile，使用本机模拟模型，没有真实记忆、机器人和凭据。
- 浏览器覆盖：普通输入仍留在原框，预览内 Enter/Ctrl+Enter/Meta+Enter 不提交；取消后重新打开为空；新会话不含上一会话内容；刷新后为空；预览标记不写临时会话事件、不通过请求和 WebSocket、不进入模型；主分条回复保持两个气泡。
- 实装范围仍建议限定在经过验证的 RC.2 Web；兼容版本、界面文案和是否要采纳这个单独手输交互，须另行评审。这里不加入任何发送、自动保存或自动从主输入读取功能。
