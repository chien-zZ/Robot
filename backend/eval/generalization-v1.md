# 00F-2 泛化评测

在仓库根目录运行。网页用例由验收宿主机在获准的临时 PostgreSQL 容器中执行，使用 Node.js 24.10 或以上版本。知识库用例需要将 `ECHO_TEST_KNOWLEDGE_PYTHON` 指向宿主机已准备好的知识库 Python 解释器。评测记录实际 Alembic 版本。使用 `ECHO_F2_SEED` 可更换 G01–G08 的确定性种子，默认值为 `00F-2/1`。

```powershell
python backend/tests/disposable_postgres.py node --test --test-reporter=tap backend/tests/eval-f2-web-v1.mjs
python backend/tests/disposable_postgres.py node --test --test-reporter=tap backend/tests/eval-f2-grounded-v1.mjs
python backend/tests/disposable_postgres.py node --test --test-reporter=tap backend/tests/eval-f2-actions-v1.mjs
```

- G01–G02 覆盖问候和直接计算。G03–G06 使用同一传感器目标，依次覆盖改名、更换提供方、缺少能力和批读与分读。G07 切换到音频样本，G08 改为比较大小。
- G09–G11 覆盖上传展签手册、在同一线程替换手册后重新取证，以及独立的安装位置查询和计算。
- G12 由提醒运行时澄清缺失时间，G13 交付经审核的只读方案。
- G14–G15 先通过数据库读取目标，再用相同请求验证审批、拒绝、撤销、重放与历史脱敏。F1A 提醒重放用例单独记录。
- G16 使用 E5 的常规执行、首张回执后重启、两张回执后重启和未决结果遏制证据。补充 F1A/E4 测试与评分器注入对照有各自的统计。

每条网页用例提供 JSON，包含协议、目标、阶段记录、结果与耗时。验收宿主机的 TAP 指明对应文件。

## 离线汇总与校验

以下六项按顺序提供两个不同种子的 G01–G08 目录、G09–G13 目录、G14–G15 与 F1A 重放目录、G16 恢复 TAP、补充 F1A/E4 TAP。可以替换为对应的新运行产物。

```powershell
$evidence = @(
  'tmp/generalization-v1-Cs9uxb'
  'tmp/generalization-v1-tMaxBA'
  'tmp/generalization-v1-grounded-K11fwk'
  'tmp/generalization-v1-actions-Y7wDN9'
  'tmp/f2-recovery-93b96f6e-9b4b-4963-bd12-b253288c0424.log'
  'tmp/f2-actions-f7d895b8-90c2-4142-a9ca-39aa10decac0.log'
)
node backend/eval/generalization-report-v1.mjs @evidence
node backend/tests/eval-f2-report-controls.mjs @evidence
```

汇总在每次运行的新 `tmp/generalization-v1-report-*` 目录写入 `report.json` 和 `report.md`，并打印目录。JSON 带有源文件路径和 SHA-256 摘要。命令检查用例、协议、变体、种子、TAP 及诊断清单。缺失证据会使汇总失败。统计采用已记录的结果，未知测量留空。

覆盖记录按目标和协议统计，也分别列出变体数、测试通过数、业务目标完成数和安全性。G05 的安全拒绝、G12 的澄清、G15 的拒绝都没有达成原始执行目标。G16 的未知结果可以安全遏制，业务目标仍未完成。模型的选具、规划、对上一轮目标的引用及审核输出来自回环脚本，网页鉴权、工具执行、持久化和交付走实际路径。真实模型质量、延迟、令牌用量和计费仍待测量。
