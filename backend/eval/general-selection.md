# 00C-2 知识库选择补充测试

在仓库根目录的宿主机终端执行。`python` 应指向已安装后端测试依赖的解释器。`ECHO_TEST_KNOWLEDGE_PYTHON` 应指向宿主机已配置的知识库解释器。

```powershell
python -B backend/tests/disposable_postgres.py node --test backend/tests/eval-general-selection.test.mjs
```

测试通过真实 HTTP 上传合成手册，使用临时 PostgreSQL 和真实检索、审核及引用交付逻辑。Chat Completions 和 Responses 的模型传输使用脚本。报告写入 `tmp/eval-general-selection-*/results.json`，逐例记录请求、追踪、工具选择、检索、审核、引用、交付、历史和任务结果。

- `S01` 起手选择并引用手册，`S02` 起手选择后因缺乏依据而拒答。
- `S03a` 起手漏选后由 `NEEDS_KNOWLEDGE` 恢复，检查草稿未出现在响应或历史。`S03b` 起手和审核都漏选，预期捕获选择与任务失败。
- `S04` 脚本在问候时调用工具，预期识别误用。`S05` 直接问候，`S06` 通过计算器得到结果。
- `S07` 使用配置的严格知识库模式，`S08` 使用显式 `/kb`。两例均排除在自愿选择分母外。

每种协议有 7 个自愿选择样例。`S03b` 和 `S04` 的契约通过表示测试检测到了预设故障。报告区分契约结果与任务结果，真实模型质量仍待验证。
