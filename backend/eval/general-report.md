# 00A 通用智能体评测报告

在仓库根目录用 Node.js 24 从已有测量生成基线报告。

```powershell
node backend/eval/general-report.mjs tmp/eval-00a-1tFEnb/results.json
```

用另一份同组测量或此前生成的 `results.json` 作对照。输出写入新的 `tmp/eval-00a-report-*`，包含 `report.md` 和 `results.json`。离线命令只读取本地报告。

```powershell
node backend/eval/general-report.mjs tmp/eval-00a-1tFEnb/results.json --previous tmp/eval-00a-WpFNdb/results.json
```

宿主机可用 `--run` 启动脚本模型与一次性 PostgreSQL 测量，随后生成报告。需要指定安装了测试依赖的解释器时附加 `--python <解释器>`。

```powershell
node backend/eval/general-report.mjs --run --previous tmp/eval-00a-1tFEnb/results.json
```

同编号、同来源、同问题和同预期的实测轮次参与比较。来源包含探针与目录文件、选择器、协议、差旅绑定、`travelStep` 可用性、默认模式和上传文件名。运行生成的请求、追踪与文档编号不参与匹配。

任务、开销、总体独立统计，实测分母仅含通过和失败。计数表统计各轮模型调用、工具执行和业务表行数净变化，上传准备阶段不计入。显式零计入实测，缺失、不支持和不适用分别统计。耗时与费用仅汇总显式记录的 `observed.latencyMs` 与 `observed.costUsd`。真实模型质量待验证。
