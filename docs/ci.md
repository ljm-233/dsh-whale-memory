# CI 维护与合并验收

这里的 CI 不接触生产配置、真实记忆库或模型密钥。检查针对 PR 当前提交及 GitHub 构造的合并结果；推到主分支后会再验一次。

| 检查 | 覆盖 |
| --- | --- |
| Core（Linux、Windows、macOS） | Node 24 便携测试；Windows 另外跑 PowerShell 5.1 安装回退 |
| Node 22 minimum | 在 Linux 上用引擎声明的最低版本 22.19.0 跑便携测试；不宣称 RC.2 支持 Node 22 |
| Settings UI and full regression | 设置页、工具传输用例、全量回归与 npm 包清单 |
| DSH host smoke | 保留旧版宿主矩阵，另验证 RC.2 的工具传输、上下文与 profile 隔离 |
| DSH RC.1 / RC.2 read-only handover | 两个版本分别跑隔离 Web/Chromium 压缩验收和无界面优雅退出回归 |
| dsh-qqbot 0.5.6 reply shape (Windows) | 保留联系人仍使用的连接器版本和独立测试 |

旧作业的显示名称保持不变。本 PR 不改仓库保护规则。启用保护时先核对当前 check contexts 和准确提交；如要增加 Node 22、RC.2 必查项，等这些作业真实通过后单独配置。不要用信息摘要取代任何平台的测试结果。

## 看红灯，不猜

- **失败且有失败步骤**：打开该步骤日志，先区分装依赖/环境失败与测试断言。
- **未分配运行器即取消**：没有测试结果。报告缺失的覆盖，不当成代码失败，也不算通过。取消原因需要另外查，不由这个状态推断。监控发现一批都未获分配时，不反复重跑。
- **未执行或跳过**：仍缺验收。重跑只认最新尝试的实际作业结果，并保留没有重跑的原成功作业。
- **整个运行被取消**：总结作业也可能没机会运行，去 Actions 的 Jobs 页看原始记录。

同一个 PR 的新提交可取消旧运行；不同 PR、主分支 push 与手动诊断分组。主分支运行不被后续同组运行强制中断；GitHub 默认仍可能替换待开始的旧运行。Actions 固定完整提交，测试使用只读权限且不保留 checkout 凭证；只给信息摘要读取 Actions 的权限。摘要不改变合并门槛。

本地可先跑：

```sh
npm run test:portable
npm test
node --test .github/scripts/ci-summary.test.mjs
```
