# 05B 离线评测汇总

在仓库根目录使用 Node.js 24 运行。逐个传入已有的本地 `results.json` 路径，至少提供一份。命令只读取指定的报告，不执行评测、不查数据库、不调用模型。

```powershell
$inputs = @(
  'tmp/eval-05a-QqZb9o/results.json'
  'tmp/eval-05a-eedZ1a/results.json'
  'tmp/eval-05a-awigNV/results.json'
  'tmp/eval-05a-I2rCBa/results.json'
  'tmp/eval-05a-weLkpo/results.json'
  'tmp/eval-05a-MutDpT/results.json'
  'tmp/eval-05a-K0o7WO/results.json'
)
node backend/eval/consolidate.mjs @inputs
```

每次执行都会在 `tmp/eval-05b-*` 新建目录，并打印目录路径。`report.md` 是中文报告，展开各次运行的「查看场景及检查来源」可核对检查文件和选择器。
`report.json` 的 `splits.development` 和 `splits["held-out"]` 分别保存开发集和留出集，按 `startedAt` 升序排列。同一时刻按输入顺序排列。

## 如何解读

- `counts` 和 `areas` 分别按本次运行和各领域从场景明细重新计数。实测覆盖为（通过数 + 失败数）/ 总数。执行错误和待验证计入分母，冻结集外的 `outsideCatalog` 单列。
- `comparison` 重新对照同组前一次运行，首份为 `null`。沿用 [05A 比较规则](README.md)，只将相同编号、领域、适配器、文件和选择器下的通过变失败计作回归。
- 可在开发集汇总中并列读取 `05A-v1` 至 `05A-v4`。`future-01-plan-dependency-validation` 自 v3 开始实测，`future-03-evidence-conflict-and-bounded-retries` 自 v4 开始实测。
  启用前的报告保留待验证记录。首份实测报告会列出来源变化，后续同源复测计入可比场景。
- 示例中前两份留出报告有 8 个可比场景。`memory-unknown-detail` 被移除，丢失覆盖。新增差旅检查通过不能证明该失败已修复。第三份留出报告仍将记忆拒答列为集外待验证。
- `measurements` 中的成本、响应耗时、恢复率均为 `null`，原因见 `reasons`。05A 未采集这些测量，不能用通过率、相邻时间差或个别恢复场景的结果替代。

退出码 0 表示完成汇总，即使输入中有失败项。重复文件、无效时间、格式或场景版本不兼容、无效分组及缺失检查来源等错误返回 2。
在仓库根目录执行 `node --test backend/tests/eval-05b.test.mjs` 可离线自测，无需上述历史文件。
