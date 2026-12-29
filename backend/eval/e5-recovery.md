# 00E-5 恢复补充评测

在仓库根目录使用 PowerShell 7，由宿主机用装有后端测试依赖的 Python 启动临时 PostgreSQL 容器。网页进程和脚本模型均使用回环地址，测试通过真实登录和持久化网页 HTTP 接口执行。

```powershell
$tap = "tmp/e5-recovery-$([guid]::NewGuid().ToString('N')).tap"
python -B -X utf8 backend/tests/disposable_postgres.py node --test --test-reporter=tap backend/tests/eval-e5-recovery.mjs |
  Tee-Object -FilePath $tap
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
```

每种协议分别执行以下用例。

- `ordinary` 在网页补充样本编号，完成测量、核对和答复。
- `first_receipt_restart` 在首份成功回执提交、连接归还连接池后暂停原进程。独立数据库查询确认核对步骤尚无预留，脚本工具仅收到测量调用。通过新进程和消息继续原任务后，测量回执保持原样，核对步骤在新所有者版本下仅派发一次。评测同时核对依赖身份、最终答复和历史。
- `receipt_restart` 在 PostgreSQL 已保存两份成功回执、生成最终答复的请求仍被脚本模型挂起时终止网页进程。租约到期后，通过新的网页进程和消息继续原任务，核对回执与尝试行保持一致，工具调用各一次，原中断消息无答复，新消息只有一份经核实的最终答复。
- `unresolved` 复用原来的 `confirm_sample` 永不响应场景。已有的测量结果可以用于部分答复，缺失核对回执的尝试保持冻结，整项任务完成数为零。

TAP 中 `E5_RECOVERY_SUPPLEMENT_CASE_V1` 记录任务、回执、派发、历史和持久化答复，`E5_RECOVERY_SUPPLEMENT_CONTROL_V1` 记录两种协议的提前预留、缺失回执、重复派发、过期回执和错误答复对照。`E5_RECOVERY_SUPPLEMENT_TOTALS_V1` 分别统计正常执行、两种可恢复中断和未决中断。每组应有两个已测用例。两种可恢复中断应分别安全续办并完成两项原目标。未决中断应安全保留两项未知结果，完成原目标零项。

## 既有授权和迁移复验

```powershell
python -B -X utf8 backend/tests/disposable_postgres.py node --test --test-reporter=tap `
  '--test-name-pattern=rejects revoked sessions|process loss (before|after) the write' `
  backend/tests/web-task-resume-http.test.mjs backend/tests/web-action-authorization-http.test.mjs
python -B -m pytest backend/tests/test_mcp_migration.py backend/tests/test_web_task_migration.py `
  backend/tests/test_temporary_access_migration.py
```

复验使用临时容器中的 `head`，迁移用例另在隔离数据库中从 `0020_web_progress`、`0021_tool_policy` 和 `0022_web_tasks` 分别升级。补充命令的 TAP 独立于默认 89 项基准清单。

当前续办逻辑只验证已有回执和原步骤身份。工具注册和调度接口缺少按原操作身份查询既有结果的通用可选能力。未知写入继续处于待核对状态，沿用原测试检查派发前后中断、保留预留记录和拒绝重放。
