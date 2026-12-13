# 安装、更新和回退

只用普通聊天和记忆？先装主插件即可。建议先在独立的 DSH profile 做一次试装，确认生效，再动现役。新装不会带来任何一条现役鱼的记忆。

## 1. 确认目标

- 在 DSH 里先建好目标 profile 并启动成功一次。下面的 `web` 是示例，换成你实际使用的名字。
- 在启动 DSH 的同一个终端运行 `node -e "require('node:sqlite'); console.log(process.version)"`。不能加载就先检查 DSH 实际用的 Node；Node 24 及以上通常不需要额外开关，还要满足宿主自己的版本要求。
- 已在用的鱼：停止写入，备份实际 SQLite、profile 配置和原安装。使用一致的 SQLite 快照；不要只复制仍在写入的 WAL 主文件。自定义路径、软链接或两条鱼可能指到同一个文件时，先核对实际指向。

## 2. 安装记忆本体

从你选定的发行版或源码检出目录运行。下面的命令让 DSH 调用它自己的插件安装流程：

**Linux / macOS：**

```sh
dsh plugin --profile web add "$PWD"
```

**Windows PowerShell：**

```powershell
dsh plugin --profile web add $PWD.Path
```

装完重启同一 profile。在已登录的 DSH Web 设置中打开「鲸娘记忆」，核对版本、空间和库路径。先用虚构内容验证一次；如果旧条目变成零，先停写并查指向。

## 3. 本地源码同步

用本仓库开发或维护已用本地安装脚本装好的副本时，从仓库根目录运行：

```sh
node scripts/install-local.mjs --profile "/你的/实际/profile"
node scripts/verify-install.mjs --profile "/你的/实际/profile"
```

PowerShell 同样可用，路径参数替换为你的实际 profile 目录。第一个命令会替换三个本地包的安装副本并自检；默认只新增主插件到启用列表，不会禁用原来已登记的配套插件。它不是只读操作。第二个命令只核对本地脚本管理的副本。同步通过后再重启，不能把源码目录改过当作运行中的副本已更新。

## 4. 可选功能

- **向量服务**用来改善按语义查找。没有它，插件仍可使用非向量功能。Windows 可查看仓库中的 `scripts/setup-embed.ps1`（需要 Python 和 uv）；自建服务可通过 `EMBED_URL` 指定。默认服务地址为本机 `http://127.0.0.1:8377/health`。
- **群语料**与**主动消息**各有自己的配置和数据，见 [群语料](corpus/README.md)、[主动消息](proactive/README.md)。先确认群成员同意采集，再开群语料；主动消息先明确投递目标，不要随主插件顺手开启。
- **QQ 独立气泡**需要对应连接器补丁。按 [QQ 分条与 Web 气泡](docs/qq-reply-bubbles.md) 检查，别让两个连接器同时使用同一个 AppID。

## 5. 回退与排查

如果插件页面消失，先核对启动的是哪个 profile，再查安装副本和启用项。升级后没看到旧记忆，不要删库，也不要盲目选择「恢复备份」。先停止写入，保留当前版本产生的新数据和日志，核对旧包、配置和备份是同一套，再在隔离 profile 做一次恢复验证。不要把另一条鱼的数据库当成这条鱼的回退副本。
