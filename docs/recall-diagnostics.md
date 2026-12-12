# 单次召回诊断

只用于本插件的 `memory_recall` 卡片模式。它是**离线回放**，不是后台追踪：不接模型、不新增工具或 Web 端点、不留诊断日志。不能据此推断过去某轮调用的工具，也不适用于 Mnemon 等其他插件。

1. 先看那轮 DSH 的工具记录：实际有没有发出调用，用的哪个工具。只有明确提示工具未注册时，才填 `--tool-evidence not-registered`；列表里没看见不一定是未注册，也可能是该会话没授权。不知道就保留默认 `unknown`；确知是本插件填 `whale`，其他工具填 `other`。确认那轮查了另一个库才填 `--store-evidence different`。这些值由操作者提供，不是脚本猜的。
2. 用隔离测试库，或用 SQLite 备份功能生成的一致快照；不要用现役库，也不要单独复制仍在写入的 WAL 主文件。准备目标 ID、该轮的记忆空间、冷热区、owner 和条数。若原查询没有关键词，省略 `--keyword-stdin`。需要关键词时走标准输入，不放进命令参数。
3. 以一组虚构数据举例：

   ```sh
   printf '%s\n' '灯塔巡检' | node scripts/diagnose-recall.mjs --db ./synthetic.snapshot.db --space sandbox --id 42 --tool-evidence whale --store-evidence same --keyword-stdin
   ```

结果区分：目标不在此快照、目标被空间/冷热区/owner 排除、目标没进关键词候选、目标匹配但没进入前 N 条、目标已返回。只输出状态和条数上限，不输出原文、关键词、路径、条目 ID 或会话 ID。发现损坏索引时不尝试修复。

脚本复用当前版本真实的过滤、排序和卡片条数上限。快照时间、索引状态、会话节流或后续权重变化都可能让回放与原轮不同；没有原轮工具证据时，结论只适用于这次回放。
