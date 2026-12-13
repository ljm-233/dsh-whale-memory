# 普通记忆库的只读归属预检

## 使用只读预检

`node scripts/preview-store-ownership.mjs --plan <json-file>` 只处理明确列出的 profile，不扫描其他路径，不打开 SQLite，也不创建目录。给它一个本地普通 JSON 文件，格式如：

```json
[
  {"profileDir":"/absolute/path/to/profile-a"},
  {"profileDir":"/absolute/path/to/profile-b","memoryPath":"/absolute/path/to/known-store-b"}
]
```

`memoryPath` 可以省略（默认库），也可用与插件同样解释的相对路径；必须填写你实际确认的配置，不从配置文件中猜。结果只显示输入顺序中的编号、库类型、状态和与之重叠的编号，不打印绝对路径、库内容或实例标识。`shared-target` 表示发现两个 profile 指向同一位置/物理库；`same-intended-target` 表示两者会创建到同一路径；`multiple-links` 表示文件还有别名；`observed` 仅表示在所列输入之间未发现重叠，**不证明独占或归属**。`directory-not-verified`、`identity-unverified` 或 `unavailable` 等都不授予权限。此工具不会自动认领、隔离或移动任何库，也不会改变插件的启动行为。

安装或迁移前可以显式运行 `node scripts/preview-store-ownership.mjs --plan <json-file> --check`。只有所列目标均可区分时才退出 0；发现重叠、额外硬链接、不可访问或无法验证的目标则退出 1，计划无效则退出 2。不带 `--check` 时是预览模式，有效计划会正常输出状态。未列出的 profile、其他机器和检查后配置变化不在覆盖范围；退出 0 不是归属证明。
