# 历史注入前缀的只读预览

这项检查只统计指定空间内、用户侧文本以已知前缀开头的历史条目。它不自动查找或打开默认库，只检查显式指定的文件，无法识别文件来源。预览不写入、迁移或删除条目，也不会改动召回。

## 用合成数据复跑

在仓库根目录运行现有夹具：

```sh
node --test tests/test-residue-preview.mjs
```

夹具会创建独立的 SQLite 测试快照。若手头已有独立的合成快照，等价的命令是：

```sh
node scripts/preview-injection-residue.mjs --snapshot ./synthetic.snapshot.db --space sandbox
```

`--snapshot` 和 `--space` 都要填写。`--space` 按传入的原始非空白值匹配，保留首尾空白；空串和纯空白仍拒绝。快照必须是一致、脱离运行的 SQLite 普通文件，且有 `entries(u, a, space)`。脚本拒绝符号链接以及硬链接数不为 1 的快照文件，也拒绝带 `-wal`、`-shm` 或 `-journal` 附属文件的快照。通过检查不能证明快照已脱离运行。硬链接仍指向同一文件，不是独立副本，不要用作快照。不要传运行中的库，也不要从仍在写入的 WAL 库单独复制主文件。

## 怎么读结果

- `scopedEntries` 是所选空间的总条数；`matchedRows` 是前缀候选条数；`distinctUserTexts` 是候选中不同用户侧文本的数量。空间 ID 和不同用户侧文本均按精确值比较，不受快照列的大小写不敏感或忽略末尾空格的排序规则影响。当前 [共享前缀表](../lib/domain/generated-input.mjs) 有六项。旧统计若只数其中两项或五项，不能直接对比。
- `withAssistant` 只数助手侧去掉首尾空格、制表符、回车和换行后仍有内容的条目；各前缀的 `withoutAssistant` 统计其余候选。按去除这些首尾空白后的存储字节判定，内含 NUL 字节也计为有内容；不判断回复是否有效、质量或保留价值。输出不带对话正文。
- `provenance.authority` 为 `unavailable`，`unknownRows` 等于 `matchedRows`。`verifiedGeneratedRows: null` 表示无法确认生成来源，不是证实有零条生成记录。前缀匹配既不能证明是注入文本，也不是清理依据。
