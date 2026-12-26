# 安装、更新和回退

只用普通聊天和记忆？先装主插件即可。建议先在独立的 DSH profile 做一次试装，确认生效，再动现役。新装不会带来任何一条现役鱼的记忆。

## 1. 确认目标

- 在 DSH 里先建好目标 profile 并启动成功一次。下面的 `web` 是示例，换成你实际使用的名字。
- 插件要求 Node 22.19.0 起的 22.x，或 Node 24 及以上（不含 Node 23.x）；同时满足 DSH 宿主自己的版本要求。在启动 DSH 的同一个终端运行 `node -e "require('node:sqlite'); console.log(process.version)"`。不能加载就先检查 DSH 实际用的 Node；Node 24 及以上通常不需要额外开关。CI 在 Linux 上额外验证 Node 22.19.0 的便携测试，三系统便携测试和 Linux DSH Web 测试使用 Node 24；Windows 便携测试不等于原生 Windows DSH Web 验收。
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

设置表单使用 DSH 提供的可选依赖 `@deepseek-ai/schemastery`。若安装方式是链接到外部源码目录，宿主需要识别该链接并提供这个 peer。无法加载时，主插件仍可运行，但不会向宿主提供配置表单。

## 3. 本地源码同步

用本仓库开发或维护已用本地安装脚本装好的副本时，从仓库根目录运行：

```sh
node scripts/install-local.mjs --profile "/你的/实际/profile"
node scripts/verify-install.mjs --profile "/你的/实际/profile"
```

PowerShell 同样可用，路径参数替换为你的实际 profile 目录。默认只替换和校验主插件；不替换、不启停已经存在的群聊语料或主动消息。只有明确要同步两个伴随插件时，才给安装和验证命令都加 `--with-companions`。第二个命令只读。同步通过后再重启，不能把源码目录改过当作运行中的副本已更新。

## 4. 可选功能

- **向量服务**用来改善按语义查找。没有它，插件仍可使用非向量功能。Windows 可查看仓库中的 `scripts/setup-embed.ps1`（需要 Python 和 uv）；自建服务可通过 `EMBED_URL` 指定。默认服务地址为本机 `http://127.0.0.1:8377/health`。
- **群语料**与**主动消息**各有自己的配置和数据，见 [群语料](https://github.com/ljm-233/dsh-whale-memory/blob/main/corpus/README.md)、[主动消息](https://github.com/ljm-233/dsh-whale-memory/blob/main/proactive/README.md)。先确认群成员同意采集，再开群语料；主动消息先明确投递目标，不要随主插件顺手开启。
- **QQ 独立气泡**需要对应连接器补丁。按 [QQ 分条与 Web 气泡](docs/qq-reply-bubbles.md) 检查，别让两个连接器同时使用同一个 AppID。

## 5. 回退与排查

如果插件页面消失，先核对启动的是哪个 profile，再查安装副本和启用项。升级后没看到旧记忆，不要删库，也不要盲目选择「恢复备份」。先停止写入，保留当前版本产生的新数据和日志，核对旧包、配置和备份是同一套，再在隔离 profile 做一次恢复验证。不要把另一条鱼的数据库当成这条鱼的回退副本。

自定义备份目录下，新快照写进按实例和库位置划分的子目录；旧的平铺快照不会被自动认领或清理。坏的当天快照应保留供人工复核，可在设置页立即补一份；下一轮会验证并采用当天可用的替代快照。

### 夜班备份没看到结果时

自动夜班日志出现「夜班未完成」且原因是 `backup-failed`，表示这轮夜班已报告备份失败（包括捕获到的备份异常）。只要同一调度器还记着该失败日期，切换空间也不会在该本地日期再次自动尝试；重启不会保留这份暂停记录。六小时备份的「备份失败」不是夜班回执。

`selfcheck.lastRun` 记录当前空间最近一次成功夜班的开始时间，不是完成时刻。它不能判断是否正在备份，也不报告回拨；怀疑回拨时，以主机的时钟和时区记录为准。缺少失败或完成回执时，先记为待确认，不等于备份已经卡住。

### 在已核对的库副本上预览整理

先核对目标 profile 和它配置的 `memoryPath`，再选用合成库或获准用于测试的库副本，不要拿旧副本判断当前库是否缺记录。从源码根目录运行（路径换成已核对的副本）：

```sh
npm run tidy -- --db "/path/to/review-copy/memory.db" --dry-run
```

即使预览也必须给 `--db`；它接受以小写 `.db` 结尾的文件，或包含 `memory.db` 的目录，不会自动读取 `memoryPath` 来找库。可用 `--config` 读取指定 profile 的整理阈值；它不决定要打开哪份库。

`--dry-run` 以只读方式打开 SQLite，不写库，但可能把缺少向量的条目文本交给向量服务。该服务默认在本机；预览前确认 `EMBED_URL` 未指向未获准的服务，有疑问就只用合成库。

### 开发时检查运行中的 Web 插件

**Linux / macOS 完整检查**：在源码检出里运行 `bash scripts/verify.sh`，需要 Bash、Node.js
和 npm。它检查源码能否导入、Web 端点，以及可运行的测试。

**Windows 原生 PowerShell 的端点检查**：已安装 Node.js 时，从源码根目录运行：

```powershell
node scripts/verify-endpoints.mjs
$LASTEXITCODE
```

退出码 `0` 表示 `status`、`selfcheck`、`mood` 三个端点符合预期；`1` 表示有失败；`2` 表示无失败但还有端点未验证。这不是全量检查，不检查源码导入，也不运行测试或宿主集成。

两种方式的端点检查默认只访问本机 `127.0.0.1:3080`，可用 `WHALE_VERIFY_PORT`
指定其他本机端口。源码能导入不等于宿主已经加载；要确认运行中的插件，请看经过鉴权且响应正常的 `selfcheck`。

指定本机 DSH 已有的拥有者会话时，可在自己的终端环境中设置
`WHALE_VERIFY_COOKIE`（Cookie 请求头的值），不要把它通过聊天、issue 或日志分享。
脚本不跟随重定向，也不输出 Cookie 或响应正文。未提供凭证时，保护端点的 401
记作「未验证」，不代表插件已加载；带凭证仍返回 401，或端点返回 404，均记为失败。
未设置 `WHALE_DSH_BIN` 时，宿主、跨轮持久性、Web 压缩交接与 Web 日记撤权四项
DSH 集成测试单列为未运行。只设置 `WHALE_DSH_BIN` 还不够：两个 Web 测试也需要
测试环境装好 Playwright 和 Chromium。在独立测试目录准备它们；若依赖装在源码检出之外，
把该测试目录的 `node_modules` 加入 `NODE_PATH`，再运行脚本。版本和安装步骤以
[CI 的 Web 验收任务](https://github.com/ljm-233/dsh-whale-memory/blob/main/.github/workflows/portable.yml) 为准；不需要修改米鱼现役 profile。
完整脚本退出码：0 全部通过，1 有失败，2 尚有未验证的项目。
