# 05A 本地评测

在仓库根目录运行，使用 Node.js 24、本地 Docker、已安装的后端依赖和知识库测试环境（在 `backend/knowledge` 运行 `uv sync --locked --extra dev`）。

Windows 默认使用仓库根目录的 `.venv`，并将已有的知识库源码和依赖路径加入评测子进程的 `PYTHONPATH`。可用 `--python <解释器路径>` 指定其他环境。

```powershell
node backend/eval/run.mjs
```

当前目录版本为 `05A-v4`，冻结 40 个场景。默认评测 30 个开发场景，使用 `--held-out` 单独运行 10 个留出场景。

使用 `--previous tmp/eval-05a-XXXXXX/results.json` 对照同组报告。支持格式版本 1 的 `05A-v1` 至 `05A-v4`。跨组、未知版本、重复编号或检查来源不完整会中止运行。

只有编号、领域、适配器、文件和选择器都一致，且两次均有断言结果时才比较通过与失败。通过变为失败记为回归。场景增减、检查来源变化、移除的失败检查及丢失的覆盖单独列出。更换检查会移除原检查并加入新检查。原先可验证的检查变为跳过、缺失或执行错误也算丢失覆盖。

## 开发集检查启用记录

`05A-v4` 启用 `future-03-evidence-conflict-and-bounded-retries`，复用 `backend/tests/unified-evidence.test.mjs` 的知识库回复测试夹具，经生产回复路径覆盖冲突拒答、单次定向补查上限、重复查询和重复片段。差旅工作器和 PostgreSQL 写入仍由宿主机后端及知识库测试验证。

```powershell
node backend/eval/run.mjs --previous tmp/eval-05a-K0o7WO/results.json
```

首次开发集运行的验收预期为 28 项通过、2 项待验证、27 项可比、1 项新增实测，回归和丢失覆盖均为 0。再次运行时，将 `--previous` 指向首次 v4 报告，同源复测预期为 28 项可比。

`05A-v3` 启用原有的 `future-01-plan-dependency-validation`，复用 `backend/tests/travel-plan.test.mjs` 中的生产执行器断言。
该检查验证过期或非法的计划在任何业务步骤前被拒绝，以及有效计划只生成一份待确认的草稿。
与 `05A-v2` 对照时，场景编号、领域和分组保持一致，检查来源发生变化，首次实测构成新的基线。以后只有同源断言才参与回归比较。
开发集中的 02、04 能力继续列为待验证，留出集沿用原场景。

## 留出集历史

`tmp/eval-05a-I2rCBa/results.json` 与 `tmp/eval-05a-weLkpo/results.json` 均标为 `05A-v1`。
前者的 `memory-unknown-detail` 失败，后者将其换成了通过的 `travel-refuse-conflicting-evidence`。
两次仅有 8 个可比的断言结果。通过数从 8 变为 9，不能据此判断记忆问题已修复。

旧检查要求上下文为空，实际召回了讨论摄影分工的轮次。探针的 `turns` 为空，表示没有指定证据轮次。仅检查上下文无法判断答复是否正确拒答。留出报告在 `outsideCatalog` 中将该项列为待验证，不计入冻结集和统计。

## 结果与复核

在仓库根目录执行 `node --test backend/eval/run.test.mjs` 可离线复核比较逻辑。后端常规测试也通过 `tests/eval-05a.test.mjs` 加载同一组自测。

每次运行在 `tmp/eval-05a-*` 生成 `results.json`、中文 `report.md` 和检查日志。已有断言通过或失败时记录相应结果，执行故障记为执行错误。缺少检查、跳过和后续票据能力记为待验证。退出码 0 表示无失败或执行错误，1 表示有断言失败，2 表示有执行错误或参数错误。

知识检索和现有差旅票据验证复用测试套件，由原测试夹具建立临时 PostgreSQL 容器并迁移到最新版本。记忆检查使用已有合成对话回放资料，覆盖上下文构建。工具和知识答复检查使用本地实现及固定替身，无需真实模型。
