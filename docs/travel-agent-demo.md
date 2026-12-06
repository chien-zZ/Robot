# 差旅报销补办演示

员工遗失差旅票据后，可以预览附有政策引用的补办清单，并确认该份预览。由另一位审批人批准后，员工会收到沙盒工单。演示使用 `travel-demo` 工作区、两份员工凭据、一份审批人凭据，以及知识库测试使用的合成差旅政策。

## 运行 API 演示

评测中的诊断测试需要 Node.js。另需准备 Python 3.12、uv 和一个用后可丢弃的 PostgreSQL 数据库。在仓库根目录打开 PowerShell，将示例数据库 URL 替换为该数据库的 URL。工作流迁移会检查数据库是否为空，或者是否专用于存储工作流数据。

```powershell
Set-Location backend/knowledge
uv sync --locked --extra dev
$env:MYPROJECT_KB_RUN_DATABASE_URL = 'postgresql+psycopg://demo:demo@127.0.0.1:55488/robot_travel_demo'
uv run --locked --extra dev python -m myproject_kb.runs_migrate
```

在同一目录下运行以下命令。进程内 HTTP 客户端直接调用 FastAPI 路由。脚本会创建一份全新的 SQLite 知识库测试数据，并向用后可丢弃的 PostgreSQL 沙盒写入一条合成工单。

```powershell
@'
import json
import os
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from fastapi.testclient import TestClient
from myproject_kb.api import create_app
from myproject_kb.db import migrate

sys.path.insert(0, "tests")
from test_policy_answers import CASES, POLICY

service = "synthetic-service-token-only"
tokens = {
    "employee-a": "synthetic-travel-employee-a-only",
    "employee-b": "synthetic-travel-employee-b-only",
    "approver": "synthetic-travel-approver-only",
}
for name, token in tokens.items():
    os.environ[f"MYPROJECT_KB_TRAVEL_{name.upper().replace('-', '_')}_TOKEN"] = token

def bearer(name):
    return {"Authorization": f"Bearer {tokens[name]}"}

def checked(response):
    response.raise_for_status()
    return response.json()

with TemporaryDirectory() as target:
    directory = Path(target)
    os.environ["MYPROJECT_KB_MODEL_ENV_FILE"] = str(directory / "empty.env")
    (directory / "empty.env").touch()
    for model in ("CHAT", "EMBEDDING"):
        os.environ[f"MYPROJECT_KB_{model}_ENABLED"] = "false"
    knowledge = directory / "knowledge.sqlite"
    migrate(knowledge)
    with TestClient(create_app(knowledge, service)) as api:
        checked(api.post("/v1/documents", params={"filename": "travel.md", "visibility": "workspace"},
                         headers={"Authorization": f"Bearer {service}", "X-KB-Workspace": "travel-demo",
                                  "X-KB-Principal": "fixture-admin", "X-KB-Role": "writer",
                                  "Content-Type": "application/octet-stream"}, content=POLICY.encode()))
        question = next(case["question"] for case in CASES if case["id"] == "lost-fare")
        preview = checked(api.post("/v1/travel-ticket", headers=bearer("employee-a"), json={"request": question}))
        print(json.dumps(preview, ensure_ascii=False, indent=2))
        path = f"/v1/travel-ticket/{preview['draft_number']}"
        ack = {"digest": preview["digest"]}
        assert api.get(path, headers=bearer("employee-b")).status_code == 404
        assert checked(api.post(path + "/confirm", headers=bearer("employee-a"), json=ack))["status"] == "confirmed"
        assert checked(api.get(path, headers=bearer("approver")))["digest"] == ack["digest"]
        result = checked(api.post(path + "/approve", headers=bearer("approver"), json=ack))
        assert result["status"] == "delivered"
        assert checked(api.get(path, headers=bearer("employee-a")))["ticket_number"] == result["ticket_number"]
        print(result["ticket_number"])
'@ | uv run --locked --extra dev python -X utf8 -
```

草稿用 `TRD-` 业务编号标识。确认摘要涵盖草稿编号、员工、工作区、清单、票据主题、版本和引用指纹。批准前，员工可将同一摘要通过 POST 提交至 `/cancel` 取消草稿。审批成功后，草稿进入 `pending` 状态，并开始向沙盒提交工单。提交结果不明确时，可通过 GET 读取草稿并查询已有工单以核对结果，也可重试确认或审批以恢复提交。查询成功会返回原有的 `TRV-` 业务编号。沙盒不可用期间，结果保持 `pending`。

差旅路由通过各自的凭据确定操作者和工作区。测试数据通过现有文档上传接口写入，使用标准知识库服务凭据。清单内容从政策原文提取，沙盒工单仅写入 PostgreSQL。

## 运行评测

```powershell
$env:MYPROJECT_KB_TRAVEL_TEST_DATABASE_URL = $env:MYPROJECT_KB_RUN_DATABASE_URL
uv run --locked --extra dev pytest -s tests/test_travel_ticket.py
uv run --locked --extra dev pytest
```

专项测试套件输出 `travel-ticket-v1` 格式的 JSON 记录，包含用例 ID、结果以及本地请求和断言耗时（毫秒）。通过的用例如果检查了引用序号或工单数量，也会输出相应结果。测试失败时，Pytest 以非零状态码退出。套件检查 PostgreSQL 中实际写入的数据，覆盖提交后响应丢失、查询暂时失败、应用重新创建和并发重试等场景。每项测试使用全新的合成知识库测试数据。可计费的模型调用会产生令牌用量和费用。本演示的模型调用次数为零。

运行 `uv run --locked --extra dev pytest -s tests/test_travel_ticket.py -k unknown_delivery`，可查看如何关联诊断记录。该测试使用回声的 Node 追踪工具初始化本地追踪，检查恢复审计记录中的请求 ID 和草稿编号是否与诊断事件中的追踪 ID 和草稿编号一致，并验证事件未记录请求正文。
