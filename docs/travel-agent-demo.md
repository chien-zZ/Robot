# 差旅报销补办演示

员工遗失差旅票据后，可以预览附有政策引用的补办清单，并确认该份预览。由另一位审批人批准后，员工会收到沙盒工单。演示使用 `travel-demo` 工作区、两份员工凭据、一份审批人凭据，以及知识库测试使用的合成差旅政策。

## 运行演示和评测

准备 Python 3.12、uv 和可用的 Docker。从仓库根目录运行以下 PowerShell 命令。测试会启动临时的 PostgreSQL 16 与 pgvector 实例，在独立数据库中通过管理台 Alembic 迁移初始化知识和工作流表，然后使用进程内 HTTP 客户端演练完整流程。

```powershell
Set-Location backend/knowledge
uv run --locked --extra dev pytest -s tests/test_travel_ticket.py
```

测试通过文档上传接口写入合成政策，并使用独立的员工、审批人和知识库服务凭据。草稿采用 `TRD-` 编号。确认摘要绑定员工、工作区、清单、票据主题、版本和引用指纹。员工可在批准前取消草稿。审批后若提交结果不明确，草稿保持 `pending`，可查询已有工单或重试审批以恢复结果。恢复后返回原有的 `TRV-` 编号。

评测输出 `travel-ticket-v1` 格式的 JSON 记录，包括用例 ID、结果以及本地请求和断言耗时。测试检查实际持久化的工单，覆盖提交后响应丢失、查询暂时失败、服务重启和并发重试。每项测试使用独立的合成记录，整个演示无需调用模型。

运行 `uv run --locked --extra dev pytest -s tests/test_travel_ticket.py -k unknown_delivery` 可单独验证恢复过程。测试使用同一数据库中的诊断记录关联请求 ID 和草稿编号，并检查诊断事件中的字段。
