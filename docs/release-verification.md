# 发行验收：先核对包，再在隔离宿主试装

适用于主插件 `dsh-whale-memory`。本流程不创建或推送标签，不上传或发布，不使用发布凭证，不新增分发渠道，不修改 CI、仓库保护、现役配置或米鱼。本地归档的校验结果不代表注册表上已有同样的字节。

## 第一阶段：只核对归档

- 记录拟用版本、tag/ref 和完整提交 SHA。已有本地 tag 要解引用到提交，确认它与声明的提交一致；RC 和正式版都应来自同一条声明的本地发行历史。标签未创建时只记「拟用标签」；本地历史不足就记「未验证」，不自动联网补记录。
- 对准独立工作目录中的 tarball，记录文件名、SHA-256 和包内 `package.json` 的 `name`、`version`。只读归档和元数据，不执行包里的代码、不安装、不写 profile。同名异哈希要重新核对。
- 这一步只能验证记录的包身份、版本和文件，不能证明宿主兼容、会话授权或数据隔离。宿主项目一律填「未运行」。

### 本地版本校验工具

在仓库内，把 `BASE_SHA` 和 `CANDIDATE_SHA` 设为已有的完整本地提交 ID，再运行：

```sh
node experiments/release-verify.mjs --verify-only --channel rc --tag v0.29.1-rc.1 --base "$BASE_SHA" --candidate "$CANDIDATE_SHA"
```

替换为实际拟用版本；正式版用 `--channel stable` 和不带 RC 后缀的拟用标签。候选须是基线的直接子提交，只改根包的版本和变更日志。校验通过不表示标签存在、归档已核对、RC 已验收或已获发布授权。

### 本地归档校验工具

用预先确认的预期摘要核对归档；不要用待校验归档现算的值替代来源记录。示例中的版本应与候选包一致：

```sh
node experiments/release-verify-archive.mjs --verify-only --archive "$ARCHIVE" --name dsh-whale-memory --version 0.29.0 --sha256 "$EXPECTED_SHA"
```

这个检查核对包名、版本和必需入口，并列出归档文件。文件清单是否完整须另行核对；摘要匹配不证明发行来源，也不算宿主验收。

若已独立冻结预期清单，可在原命令上同时加下面四个参数。四项必须齐全；校验失败不会回退到只列文件。这是本地只读核验，不上传归档，也不发布。

```sh
node experiments/release-verify-archive.mjs --verify-only --archive "$ARCHIVE" \
  --name dsh-whale-memory --version "$CANDIDATE_VERSION" --sha256 "$EXPECTED_SHA" \
  --expect-manifest "$EXPECTED_MANIFEST" --expect-manifest-sha256 "$EXPECTED_MANIFEST_SHA" \
  --expect-commit "$EXPECTED_COMMIT" --expect-profile-sha256 "$EXPECTED_PROFILE_SHA"
```

清单使用 `whale-release-manifest-v1`：无 BOM 的紧凑单行 UTF-8 JSON（例如 `JSON.stringify(value) + "\n"`，末尾仅一个 LF）；记录包名、版本、完整 Git commit/tree、打包配置摘要及按路径排序的 `files`（每项为 `path`、`size`、`sha256`）。调用方先从已核对的 Git 树原始字节和固定的 npm 打包规则独立生成、冻结清单，再核验待验包；不要用待验包或它的文件列表回填预期。命令中的 SHA-256 参数均为 64 位小写十六进制，清单摘要、提交 ID 和打包配置摘要应来自包外记录。

`local-archive-manifest-match` 只说明包内路径、字节数和 SHA-256 与冻结清单相符。工具核对声明的提交 ID，tree 只检查格式；调用方仍须独立核对 commit/tree 的关系。匹配不证明它们实际参与构建、发行来源、任何平台的宿主验收或发布获准。

## 第二阶段：仅在临时 QA profile 验收

先写明 OS、DSH、Node 版本和涉及的连接器。使用独立测试目录、已建好的临时 QA profile 和合成库，核对不指向现役；本阶段不承诺离线，也不授权部署。

1. **新装。** 重核 SHA-256，再把验过的本地 `.tgz` 直接交给 DSH。[DSH RC.2 官方说明](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.3.0-rc.2/docs/user/develop/basic/publish.md#L182-L186)支持此入口，例如 `dsh plugin --profile release-qa add "./验收包.tgz"`（替换为实际临时 profile 和归档路径）。只有固定宿主要求目录、或单独验证故障注入时，才安全解包到临时目录；目录安装按[安装与回退](../INSTALL.md)。重启后核对加载版本和实际库位置，试读写一条合成记录。
2. **升级、回退。** 从声明支持的旧版出发，预留 QA 旧包、配置和一致的 SQLite 快照。升级后核对原合成条目仍在、读写正常；回退后重启，确认旧版本及恢复的合成数据可用。源码同步以及 `install-local.mjs` 中注入 `EPERM` 的回退测试，均不能替代普通 DSH 安装的回退验收。

## RC 和正式版分别放行

- **RC：** 在每个声明的平台组合上，用候选归档跑完新装、升级、回退；记录实际结果。
- **正式版：** 候选须是已验收通过的同一目标 `X.Y.Z` RC 的直接子提交。记录该 RC 的完整提交、tarball SHA-256 和逐平台结果。相对 RC，根 `package.json` 只改顶层 `version`；在 [CHANGELOG.md](../CHANGELOG.md) 的「未发布」下新增带说明的正式版小节，原 RC 小节及更早历史原样保留。不得改动其他路径、字段、代码或随包文件集合；如有变化，回到新的 RC。重建正式包、复核包身份和文件清单、重新计算 SHA-256，并用正式包重跑新装、升级、回退；不得沿用 RC 的哈希或结果。

## 怎么记录验收结果

每项记包名、包内版本、完整候选提交、安装实际使用的归档 SHA-256、OS/架构、Node 和 DSH 版本、验收项、结果和脱敏证据。升级和回退再记前后两个包的摘要。没跑是「未运行」；证据缺失或对不上是「未验证」，不能填「通过」。

- **同包还是不同包。** 两个平台要对实际安装的归档分别计算摘要。即使来自同一提交、版本和文件数也相同，摘要不同就不能互相佐证；若确实按平台分包，分别声明目标平台和对应摘要。
- **导入不是宿主验收。** npm 安装和 JS 模块导入只证明这个包能安装、导入。DSH 新装、升级、重启后的鉴权读写和回退均要单独记录；用错旧包的回退不算通过。手动回退也不能证明自动回退。
- **RC 和正式包分开记。** 正式包的新摘要需要新的实跑回执；缺少任一声明支持的平台或验收项，都不放行。

只附脱敏证据，不保留配置、凭证或数据正文。跳过、未鉴权响应和[跨平台 CI](ci.md)不能替代相应的实际宿主验收。回执不授权创建标签、上传、发布或部署。
