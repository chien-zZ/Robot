# 回声知识库后端

这是回声的知识库 Python 包，为网页对话、QQ 和微信提供共享知识库问答。该包可独立安装和运行测试。

```powershell
Set-Location D:\Robot\backend\knowledge
uv sync --locked --extra dev
uv run --locked --extra dev pytest
```

测试需要可用的 Docker。测试套件自动创建临时 PostgreSQL 16 与 pgvector 实例，为各用例分配独立数据库，并使用合成文档和模拟模型。覆盖文档解析、上传与替换、分类和权限、全文与向量问答、引用回看、处理方案与办事清单逻辑。

文档、全文索引、向量、诊断事件和处理方案共用 `echo_console`，由管理台的 Alembic 迁移初始化。向量检索先限制文档访问范围及嵌入签名和维度，再执行精确余弦距离排序，同时保留关键词及稀疏检索。回声后端通过进程管道调用现有 FastAPI 业务路由。通过回声管理台端口的 `/v1/` 接口管理资料时，需要服务凭据以及工作区、主体和角色声明。安装和使用方式见[本地启动文档](../../docs/local-console.md#知识库和网页对话)。
