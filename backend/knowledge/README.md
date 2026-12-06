# 回声知识库后端

这是回声的知识库 Python 包，为网页对话、QQ 和微信提供共享知识库问答。该包可独立安装和运行测试。

```powershell
Set-Location D:\Robot\backend\knowledge
uv sync --locked --extra dev
uv run --locked --extra dev pytest
```

测试用例使用临时 SQLite 文件、合成文档和模拟模型。覆盖文档解析、上传与替换、分类和权限、全文与向量问答、引用回看、处理方案与办事清单逻辑。

文档和向量使用 SQLite，处理方案使用独立配置的 PostgreSQL。回声后端通过进程管道调用现有 FastAPI 业务路由。通过回声管理台端口的 `/v1/` 接口管理资料时，需要服务凭据以及工作区、主体和角色声明。安装和使用方式见[本地启动文档](../../docs/local-console.md#知识库和网页对话)。
