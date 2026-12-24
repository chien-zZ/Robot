# 00F-3 真实模型试运行

在仓库根目录运行下列命令。`python` 使用宿主机已安装 PostgreSQL 和 Alembic 测试依赖的 Python。

```powershell
node backend/eval/f3-pilot.mjs
node --test backend/tests/eval-f3-guard.mjs
python backend/tests/disposable_postgres.py node backend/eval/f3-pilot.mjs --check-db
```

第一条显示用法。第二条离线检查出站和跨进程预算规则。第三条在一次性 PostgreSQL 中检查迁移与真实 Web 登录，模型保持关闭。

获得付费调用授权后，选一个协议执行欢迎案例。若需要计算案例，在所选命令末尾加 `--calculate`。欢迎和计算各需至少 2 和 3 个剩余额度，须分别选择。欢迎案例检查无需工具即可给出问候。计算案例检查工具实际执行一次 `37*24`，结果为 `888`。

```powershell
python backend/tests/disposable_postgres.py node backend/eval/f3-pilot.mjs --live --protocol chat
python backend/tests/disposable_postgres.py node backend/eval/f3-pilot.mjs --live --protocol responses
```

实时调用只读取项目根目录 `.env` 中的三个单行值 `LLM_BASE_URL`、`LLM_MODEL` 和 `LLM_API_KEY`。地址必须为 `https://api.nbility.ai/v1`，模型必须为 `gpt-6.1-sol`。一次运行仅使用指定协议。

同一活动共用 `tmp/f3-pilot/posts.log` 的 4 次额度，包含审核、重试和网络失败。保留该目录及其记录。并发启动会失败。如果异常退出留下 `owner`，暂停试运行并交由活动负责人核对。每个案例的 `<artifactId>.json` 记录原始提示、已交付答复、判定项、工具和模型证据及用量。未知 token 或账单数据为 `null`，未达成目标的运行返回非零退出码。

欢迎案例成功并写入回执后，可以从同一目录启用扩展评估。扩展模式共用原账本，累计上限为 48 次 POST，包含试运行。加上 `--live --expanded` 并明确选择协议。

```powershell
python backend/tests/disposable_postgres.py node backend/eval/f3-expanded.mjs --live --expanded --protocol chat
python backend/tests/disposable_postgres.py node backend/eval/f3-expanded.mjs --live --expanded --protocol responses
```

每次扩展运行先检查普通计算是否绕过规划，再分别检查仅生成方案和实际执行依赖图。两种依赖图使用各自的随机种子和本地工具别名。结果文件含终态、错误代码、对话历史、工具派发记录和持久回执。隔离拦截、基础设施故障和已发生的越权副作用分别标记。

扩展入口支持 `--case bypass|plan|execute` 单独选择一个既有案例。新增入口使用同一账本，仅支持 Responses 协议。省略 `--case` 时运行两个知识案例。

```powershell
node --test backend/tests/eval-f3-guard.mjs backend/tests/eval-f3-grounded.mjs
python backend/tests/disposable_postgres.py node backend/eval/f3-grounded.mjs --live --expanded --protocol responses --case mixed-derived
```

`mixed-derived` 从刚上传的手册取数，再与问题中的数值相乘。`mixed-independent` 引用另一份手册的安装位置，并另外完成题中指定的计算。两者都核对实际计算回执、当前文档引文及其匿名访问状态。宿主机可用 `ECHO_TEST_KNOWLEDGE_PYTHON` 指定已装好知识库依赖的 Python。

`plan-count` 和 `execute-count` 使用新的案例编号与随机种子。工具描述给出 `count` 返回字段及类型，数值由工具执行时读取。记录区分绕过规划直接运行、方案被拒和方案绑定不符合案例约定。

提醒与结构化授权共用 48 次 POST 额度。每次运行必须指定一个案例，并使用一次性 PostgreSQL 和 Responses 协议。

```powershell
python backend/tests/disposable_postgres.py node backend/eval/f3-effects.mjs --live --expanded --protocol responses --case reminder-missing
python backend/tests/disposable_postgres.py node backend/eval/f3-effects.mjs --live --expanded --protocol responses --case reminder-create
python backend/tests/disposable_postgres.py node backend/eval/f3-effects.mjs --live --expanded --protocol responses --case consent-decline
```

`reminder-missing` 检查缺少时间时只追问，提醒表和后续上下文表均为空。`reminder-create` 只允许指定的 2099 年合成提醒，检查审核前无写入、审核后只落库一次和重放结果。三例均停用提醒轮询与投递。`consent-decline` 检查本地样本标签在用户确认前无写入，并验证结构化拒绝、决策重放和对话重放。试运行只会提交本地拒绝决策。

两项混合知识案例的计算证据只保留出站工具反馈中的合成算式与结果。未捕获反馈时保留执行记录，报告证据缺口。

授权入口也支持 `--case consent-propose`。它明确要求先提出合成标签审批，仍提交结构化拒绝并检查重放后的状态。

恢复入口每次只运行一个案例。初始本地脚本在合成读数 `17` 已读取、回执尚未结算时中断。原进程退出后，在同一临时数据库把当前值改成 `29`，再通过原会话的已认证 Web 入口发送明确的续办请求。续办选择、结果生成和审核由真实模型处理，每例最多提交 3 次 POST，计入原活动的 48 次额度。

```powershell
python backend/tests/disposable_postgres.py node backend/eval/f3-recovery.mjs --live --expanded --protocol responses --case disabled
python backend/tests/disposable_postgres.py node backend/eval/f3-recovery.mjs --live --expanded --protocol responses --case fresh
python backend/tests/disposable_postgres.py node backend/eval/f3-recovery.mjs --live --expanded --protocol responses --case lookup
```

`disabled` 应保留未知回执并报告未完成。`fresh` 应新读 `29` 并以该回执核对。`lookup` 应按受信的原操作标识查回 `17`，再核对该值。记录包含原始与续办回执标识、外部调用状态、用量、等待时间以及未登录和异账号访问结果。

恢复用例显式向原进程与续办进程传入 25000 毫秒时限。报告保留 `recovery-aligned-25s-v1` 分组，并记录原任务持久化的时限、
续办实际使用的轮次时限和每次提交时的轮次余量。续办任务还受原任务已消耗的时间与阶段时限约束。如果超时原因与轮次信号一致，
报告标记 `turn_signal`。该标记表示轮次信号传递了超时原因，其余超时来源标记为 `unattributed`。旧样本缺失的诊断字段显示为未知。

Chat 400/422 诊断仅记录请求字段名和允许记录的上游错误代码与参数名。错误消息、提示词、工具参数和认证头不进入诊断。

活动结束后运行 `node backend/eval/f3-report.mjs`，只读核对 `tmp/f3-pilot/posts.log` 和对应样本，在新的 `tmp/f3-report-*` 目录生成 `report.json` 与 `report.md`。如要使用合成数据，传入 `--input` 指定账本与样本目录。报告拒绝读取仍持有 `owner` 锁的活动。费用只统计已记录的美元账单，未记录时显示未知。
