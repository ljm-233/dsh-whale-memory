# QQ 自然分条与 Web 气泡

在 **鲸娘记忆 → 设置 → QQ 回复方式** 中，三个开关默认开启：

- **QQ 群聊自然分条**、**QQ 私聊自然分条**：只改变机器人原本就会回复的消息。模型在一次生成时选择一条或两三条，不额外调用分条工具。关掉后不再拆分该类自然回复。
- **QQ 普通回复也显示气泡**：仅改 Web 样式；普通回复不会因此发送多次，已有分条仍显示为多个气泡。Web 气泡不是 QQ 的送达回执。

文字引用可以分条，引用的旧话不能指定新回复的条数。文件、图片、歧义或失败走原回复流程。无需改变现有权限、绑定或记忆库。

## 连接器

实际 QQ 多条发送需搭配 **@xmanrui/dsh-im 5.13.0** 的补丁版。官方同版不会自动获得该能力。本仓库附带针对 [上游提交 fd0f783](https://github.com/xmanrui/dsh-im/commit/fd0f783b76409307f6055a9c303799f4331cc949) 的补丁，不自动安装或改动上游。

在独立的上游源码检出中切到上述提交，再运行：

    git apply --check /path/to/dsh-whale-memory/contrib/dsh-im/qq-reply-shape-v5.13.0.patch
    git apply /path/to/dsh-whale-memory/contrib/dsh-im/qq-reply-shape-v5.13.0.patch

按上游锁文件安装构建依赖、构建并自检。先在隔离 DSH profile 验证再考虑部署。不要覆盖现役目录中的定制文件，不要让两个 QQ 连接器同时接管同一个群。

备用 dsh-qqbot 未纳入这次正式补丁，不承诺真实 QQ 群或私聊兼容。
