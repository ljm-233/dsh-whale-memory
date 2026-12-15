# #28：只在 Web 里预览，不发送

这是一个独立、未发布的 RC.2 实验包，不属于默认鲸娘安装或 npm 包。它不是早先从工具回执显示气泡的草案实现，不读取工具结果、会话记录或原聊天输入框。
走 DSH RC.2 已声明的 session-scoped `conversation.input.dock` 公开列表扩展，只用宿主注入的会话 ID 做 React 实例的生命周期键。没有会话绑定或没有公开输入栏 dock 时不显示入口。未验证更早宿主版本，不回退到 DOM 选择器、私有接口或其他会话。

点「分条预览」，在单独的框里手输或粘贴你主动选中的文本；两个或三个非空片段之间，用独占一行的 `‹分条›`。显示「仅预览 · 未发送」，按原文字显示，不解释 HTML 或 Markdown。预览不会改主输入、写聊天历史、调用模型、创建工具或 QQ 发送；面板无发送按钮。取消、切换会话、刷新或卸载后清空，不缓存。试验不让 QQ 消息的「只预览」文本进入这个面板。

## 合成验收

- `node --test experiments/web-presend-local-preview/test-pure.mjs` 验证分隔、长度、控制字符、没有会话时不显示不同会话键、没有 slot 服务或 dock 时不注册。
- 设置 `WHALE_DSH_BIN`、`WHALE_CHROMIUM`，确保 Node 可解析 `playwright`，运行 `node experiments/web-presend-local-preview/test-web.mjs`。只安装到新建临时 RC.2 profile，使用本机模拟模型，没有真实记忆、机器人和凭据。
- 浏览器覆盖：普通输入仍留在原框，预览内 Enter/Ctrl+Enter/Meta+Enter 不提交；取消后重新打开为空；新会话不含上一会话内容；刷新后为空；预览标记不写临时会话事件、不通过请求和 WebSocket、不进入模型；主分条回复保持两个气泡。
- 实装范围仍建议限定在经过验证的 RC.2 Web；兼容版本、界面文案和是否要采纳这个单独手输交互，须另行评审。这里不加入任何发送、自动保存或自动从主输入读取功能。

## 独立验收记录（不是常规 CI）

在同一准确提交上，明确记录 DSH `0.3.0-rc.2`、Node、Chromium 和系统版本；两次浏览器运行使用各自新建的临时 HOME/profile、只监听回环地址的模拟模型、无 QQ 和真实凭据。常规 CI（包括名称里有 RC.2 / Chromium 的交接任务）不运行本实验：它通过，不代表预览已通过；macOS 的普通核心任务则仍按原有门禁单独记录。

| 检查 | 明确通过信号 |
| --- | --- |
| `node --test experiments/web-presend-local-preview/test-pure.mjs` | 纯逻辑、会话键以及无 dock / 无会话退出；不作为实机证明 |
| `node experiments/web-presend-local-preview/test-web.mjs --control` | 仅安装默认插件，真实 Web 没有预览入口，普通两条回复正确显示：`WEB_PRESEND_PREVIEW_CONTROL_OK` |
| `node experiments/web-presend-local-preview/test-web.mjs` | 显式加入实验，键盘/取消/换会话/刷新、DOM 纯文字、Web 请求和 WebSocket、模型调用数、临时事件和浏览器存储都符合隔离：`WEB_PRESEND_PREVIEW_OK` |
| `npm pack --dry-run --ignore-scripts --json` | `files` 不含 `experiments/` 下任何文件 |

只齐全记录四项后，报告「RC.2 隔离 Web 验收通过」。较早宿主或非 Linux 真机、真实 QQ 不在该结论范围内；CI 未获 macOS runner 也不能算通过。必要时可另议一条显式命名的候选验收任务，不能拿现有交接任务替代，也不删减现有门禁。
