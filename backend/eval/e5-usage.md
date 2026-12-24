# E5 评测命令

在仓库根目录运行。需要 PostgreSQL 的命令由宿主机通过 `disposable_postgres.py` 执行，使用临时容器和隔离数据库。

## 规划与执行

```powershell
python backend/tests/disposable_postgres.py node --test --test-reporter=tap backend/tests/eval-e5-web-v1.mjs
```

命令打印本轮 `tmp/e5-v1-*` 目录。每个用例写入一份 JSON。报告中的用例总耗时包含环境准备和证据读取。

## E1–E4 原始测试与覆盖报告

```powershell
$tests = @(
  'task-execution', 'task-plan-reminders', 'task-plan',
  'web-action-authorization-http', 'web-task-actions', 'web-task-admission-http',
  'web-task-continuation', 'web-task-execution-http', 'web-task-owner',
  'web-task-plan-http', 'web-task-receipts', 'web-task-resume-http'
) | ForEach-Object { "backend/tests/$_.test.mjs" }
$tap = "tmp/e5-stages-$([guid]::NewGuid().ToString('N')).tap"
python backend/tests/disposable_postgres.py node --test --test-reporter=tap @tests | Tee-Object -FilePath $tap
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

node backend/eval/e5-report-v1.mjs 'tmp/实际的E5目录' $tap --require-measurements
node backend/tests/eval-e5-report-controls.mjs $tap
```

报告输出 `report.json` 和 `summary.md`。测试编号和名称须与 89 项基准清单一致。严格模式还要求八项 E4 授权诊断和两项 E3 恢复诊断齐全。

## E4 对侧协议故障用例

```powershell
python backend/tests/disposable_postgres.py node --test --test-reporter=tap backend/tests/eval-e5-action-mirror.mjs
```

六项故障用例使用各自的对侧协议。此次 TAP 可独立留存。写入前后进程中断的用例以对侧协议生成待确认操作，故障子进程在模型调用前停止。

这些评测使用脚本模型和合成工具，覆盖网页请求、工具编排、授权与数据持久化。真实模型的自主择具、规划质量、延迟和计费属于独立评测。E4 的授权结论适用于被测的受保护本地操作。既有提醒继续使用原有确认和权限规则。
