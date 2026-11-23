# 知识库后端

源码来自 `D:\myproject\apps\kb-agent-platform` 的工作区，源仓库基线为 `73e1ad6`。这个 Python 包可独立安装和运行测试，用于保留迁移前的业务行为。

```powershell
Set-Location D:\Robot\backend\knowledge
uv sync --locked --extra dev
uv run --locked --extra dev pytest
```

测试用例使用临时 SQLite 文件、合成文档和模拟模型。覆盖文档解析、上传与替换、分类和权限、全文与向量问答、引用回看、处理方案与办事清单逻辑。

本批沿用源知识库的存储契约。文档和向量使用 SQLite，处理方案使用独立配置的 PostgreSQL。服务目前由 FastAPI 提供，绑定到本机地址，业务请求需要服务凭据和明确的工作区、主体、角色声明。管理台入口和共享数据库接入由后续迁移接通。
