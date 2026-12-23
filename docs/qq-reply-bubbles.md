# QQ 自然分条与 Web 气泡

在 **鲸娘记忆 → 设置 → QQ 回复方式** 中，三个开关默认开启：

- **QQ 群聊自然分条**、**QQ 私聊自然分条**：只改变机器人原本就会回复的消息。模型在一次生成时选择一条或两到五条，不额外调用分条工具。关掉后不再拆分该类自然回复。
- **普通回复也显示气泡**：QQ 和 DSH 网页的普通回复都显示气泡，仅改 Web 样式；普通回复不会因此发送多次，已有分条仍显示为多个气泡。Web 气泡不是 QQ 的送达回执。

文字引用可以分条，引用的旧话不能指定新回复的条数。 独占一行的分条标记仍是唯一分界；每条内完整的单反引号行内代码（如 `USER.md`）保持原样。代码块、列表和未闭合的反引号仍走单条回退。dsh-im 补丁允许带文字的图片消息和段内 Markdown 链接分条；文件、带媒体引用、歧义或失败走原回复流程。无需改变现有权限、绑定或记忆库。

## dsh-im 5.13.0

实际 QQ 多条发送需搭配 **@xmanrui/dsh-im 5.13.0** 的补丁版。官方同版不会自动获得该能力。本仓库附带针对 [上游提交 fd0f783](https://github.com/xmanrui/dsh-im/commit/fd0f783b76409307f6055a9c303799f4331cc949) 的补丁，不自动安装或改动上游。

在独立的上游源码检出中切到上述提交，再运行：

    git apply --check /path/to/dsh-whale-memory/contrib/dsh-im/qq-reply-shape-v5.13.0.patch
    git apply /path/to/dsh-whale-memory/contrib/dsh-im/qq-reply-shape-v5.13.0.patch

按上游锁文件安装构建依赖、构建并自检。先在隔离 DSH profile 验证再考虑部署。不要覆盖现役目录中的定制文件，不要让两个 QQ 连接器同时接管同一个群。

## dsh-qqbot 0.5.6（Windows 试装验证）

使用 npm 发布对应的[上游提交 2ff091c](https://github.com/tencent-connect/dsh-qqbot/commit/2ff091ccda0fef6467b184ccc0998768d461182b)，不要直接在已安装的发行包目录套源码补丁。把本仓库的这个补丁应用到独立检出后再构建：

    git apply --check /path/to/dsh-whale-memory/contrib/dsh-qqbot/qq-reply-shape-v0.5.6.patch
    git apply /path/to/dsh-whale-memory/contrib/dsh-qqbot/qq-reply-shape-v0.5.6.patch
    npm ci
    npm run build
    npm test -- src/transport/inbound.test.ts src/transport/outbound.test.ts src/transport/whale-shape.test.ts

Windows PowerShell 若受脚本执行策略影响，使用 npm.cmd；构建前确认 Node 可从当前 PATH 调用。使用包含上述三个开关的鲸娘记忆版本，不要仅凭两个安装包都显示 0.29.0 来判断是否包含功能。要离线核对回复结构，可用 Node 运行 contrib/dsh-qqbot/verify-web-contract.mjs，依次传入编好的 QQ 连接器根目录和鲸娘记忆 client.js 的绝对路径。此自检不连接 QQ。

在 DSH RC.1，一次成功且未在 QQ 展示结果的本地 `write` 不再取消自然分条。最终正文仍需由模型明确写出分条标记；普通空行不拆。写入未完成、失败、缺少宿主文件结果、使用其他工具或投递附件时，继续使用原先的单条回退。

两个连接器只选你现役用的那个，不切换绑定。升级前保留连接器/profile 备份和本地定制差异，包括可能的名字唤醒或群聊入站处理。即使补丁没改到这些文件，在干净源码上重建也不会自动带上个人定制。测试 profile 使用独立测试机器人和空测试记忆库；不能同时用现役 AppID 建第二条连接。开启自然分条时，参与判定的私聊文本等本轮完成后再发，关闭后保留原流式。已在 Windows 实机验证 QQ 独立分条与 Web 气泡对应；其他设备上的本地定制不在此验证范围内。
