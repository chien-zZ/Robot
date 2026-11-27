# 本地多 QQ 管理台

单个个人微信可接入同一后台，在「机器人」中扫码、授权或暂停，在「回复名单」中选择好友和群。部署及切换见[个人微信管理后台接入](deploy-wechat.md#接入现有管理后台)。

Linux 服务器上的安装、SSH 访问和开机自启见[多账号管理台服务器部署手册](deploy-console.md)。

管理台在本机回环地址提供一个管理员入口。每个 QQ 实例使用独立的 NapCat 容器、扫码图、连接令牌和登录卷。回复名单按实际 QQ 号保存；新账号登录后默认暂停回复。模型配置供本管理台内所有已授权实例共用。

## 本机启动（Windows PowerShell）

以下命令都在项目根目录执行。准备 Node.js 24.15+（24.x）、Python 3、Docker Compose V2，并先启动 Docker。使用 QQ 时，本机需要导入 NapCat v4.18.42 镜像。每条命令成功后再执行下一条。

### 首次启动

1. 安装依赖、构建网页，生成本地配置并启动 PostgreSQL。

```powershell
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix frontend run build
python -m venv .venv
.\.venv\Scripts\python -m pip install -r backend/console-db/requirements.txt
.\.venv\Scripts\python scripts/setup_console.py
docker compose -f .qq-console/compose.json up -d database
```

2. 检查数据库。等待输出 `accepting connections`，再继续下一步。若尚未就绪，稍等后重试。

```powershell
docker compose -f .qq-console/compose.json exec -T database pg_isready -h 127.0.0.1 -U postgres -d qq_console
```

3. 确认目标为本地专用数据库 `qq_console`（宿主机默认端口 `25433`），执行已授权的初始化迁移。

```powershell
.\.venv\Scripts\python -m alembic -c backend/console-db/alembic.ini upgrade head
```

4. 迁移成功后启动管理台。首次同时启用知识库和网页对话时，使用[知识库和网页对话](#知识库和网页对话)中的启动步骤。

```powershell
node backend/console.mjs
```

### 后续启动

首次初始化完成后，先启动已配置的容器，确认 PostgreSQL 就绪。

```powershell
docker compose -f .qq-console/compose.json up -d
docker compose -f .qq-console/compose.json exec -T database pg_isready -h 127.0.0.1 -U postgres -d qq_console
```

看到 `accepting connections` 后，在项目根目录分别打开 PowerShell 窗口，每个窗口执行一条命令。

```powershell
# 后端终端
npm --prefix backend run dev
```

```powershell
# 管理台前端终端
npm --prefix frontend run dev -- --app admin
```

```powershell
# 网页聊天前端终端，按需开启
npm --prefix frontend run dev -- --app chat
```

浏览器访问管理台 `http://127.0.0.1:5173/` 或网页聊天 `http://127.0.0.1:9090/`。两套前端都代理到 `127.0.0.1:8080`，后端在同一个端口处理管理台 API 和 `/api/chat`。端口固定，占用时对应命令在当前 Shell 报错并退出。每个窗口实时显示本进程日志，按 Ctrl+C 停止当前进程。前端源码变化后自动重新构建，刷新网页即可。

更换代码版本时，根据版本变更重新安装依赖，并在有数据库迁移时对现有数据库执行已授权的迁移。需要后端直接提供构建产物时，先运行 `npm --prefix frontend run build`，再按首次启动所示运行 `node backend/console.mjs`。

### 打开与停止管理台

使用 `.qq-console/admin-password.txt` 中的管理员口令登录。后端直接提供构建产物时，管理台默认在 [8080](http://127.0.0.1:8080/)，可通过 `.qq-console/settings.json` 中的 `port` 配置。浏览器会话有效期八小时，退出或进程重启后需重新登录。

在运行管理台的终端按 Ctrl+C。需要同时停止 PostgreSQL 和 QQ 容器时，再运行以下命令。容器卷会保留。独立启动的知识库进程可在它自己的终端按 Ctrl+C 停止。

```powershell
docker compose -f .qq-console/compose.json stop
```

## 绑定账号和授权

1. 新安装的「机器人」列表为空。选择 QQ 或微信并点击添加，使用对应的手机客户端扫码确认。同一账号在其他机器运行时，新登录可能使原连接下线。
2. 登录后核对页面显示的昵称和 QQ 号，点击「授权此账号回复」。如果同一 QQ 已在另一实例获授权，先暂停原实例，才可转移授权。
3. 在「回复名单」选择机器人，分别查看好友和群聊。可按名称、备注或号码搜索。开关保存后对下一条消息生效；群里只有真正提及当前账号的文字消息会触发回复。
4. 「暂停自动回复」可以随时撤销回复权限，保留登录态和名单。离线时也可暂停之前授权的账号。重新扫码换号后，新账号需要单独授权。
5. QQ 上限为十六个，每个使用独立容器并单独扫码。当前支持添加一个个人微信实例，连接服务与扫码方式见[微信部署说明](deploy-wechat.md)。
6. 点击「删除实例」并核对编号、账号。QQ 会清理该实例的容器、登录卷、二维码和连接配置。微信会退出连接服务中的登录并移除管理台实例。账号的回复名单可在重新添加、扫码和授权后继续使用。删除中断可点击「继续删除实例」。

首次使用空管理库时，如本机留有原单账号配置和明确的 `QQ_ACCOUNT`，管理台导入该账号的名单、回复模式及已有模型连接配置。导入后的账号初始为暂停。已有旧部署时，在切换同一个 QQ 前先停旧程序，再在管理台扫码和授权。旧聊天记录留在原数据库。

## 模型与本地数据

在「模型设置」选择固定回复或大模型回复。模型模式填写兼容接口的 Base URL、模型名和 API Key。密钥保存在 PostgreSQL 中，以 AES-256-GCM 加密，页面只显示是否已配置。修改基础地址后需重新填写已配置的密钥。

在「系统提示词」填写机器人的身份、说话方式，以及遇到哪些情况应转人工。最多可填 2000 字，与内置的对话和记忆规则一起发送给模型。清空并保存即可恢复默认。

### 知识库和网页对话

知识库由 Robot 后端按需调用，需要 uv 和 Python 3.12+。首次启用时，从项目根目录安装锁定依赖并初始化专用知识库文件。升级时按版本要求更新依赖及迁移。

```powershell
uv sync --project backend/knowledge --locked
uv run --project backend/knowledge --locked python -m myproject_kb --database .qq-console/knowledge.sqlite3 migrate
```

按日常步骤启动 Robot 后端和所需前端即可。后端从 `backend/knowledge/.venv` 按需启动 Python，通过进程管道调用知识库。网页对话、QQ 和微信的检索共用该入口。后端直接提供构建产物时，设置 `ROBOT_WEB_CHAT=1` 后运行 `node backend/console.mjs` 来启用网页对话。

资料管理接口沿用 `/v1/` 路径，由管理台后端提供。启用接口时，通过部署环境为 Robot 后端和管理客户端配置同一个 `MYPROJECT_KB_SERVICE_TOKEN`。可用 `python -c "import secrets; print(secrets.token_hex(32))"` 生成令牌并存入凭据存储。`robot-chat` 工作区的共享资料可被网页访客及获授权的 QQ、微信聊天读取。

```powershell
$headers = @{
  Authorization = "Bearer $env:MYPROJECT_KB_SERVICE_TOKEN"
  'X-KB-Workspace' = 'robot-chat'; 'X-KB-Principal' = 'robot-admin'; 'X-KB-Role' = 'writer'
}
Invoke-RestMethod -Method Post -Headers $headers -InFile .\manual.md -ContentType 'application/octet-stream' `
  -Uri 'http://127.0.0.1:8080/v1/documents?filename=manual.md&visibility=workspace'
```

在「模型设置」保存「知识库问答」后，获授权的 QQ 和微信消息会先检索。使用「大模型回复」时，发送 `查知识库：问题` 可单轮检索。启用网页对话后，访客从 [网页对话](http://127.0.0.1:9090/) 选择模式。最近六轮存于服务内存，闲置 30 分钟过期。后端直接提供构建产物时，可通过 `.qq-console/settings.json` 的 `webChatPort` 配置端口。

对外提供网页时，将 HTTPS 反向代理指向网页对话端口（默认 `127.0.0.1:9090`），并保留访问域名的 `Host`。网页对话端口提供根路径、聊天资源和问答接口。示例配置继续使用迁入包现有的 SQLite 存储。

本地开发的后端健康检查为 [8080/healthz](http://127.0.0.1:8080/healthz)，两个前端均转发该路径。后端直接提供网页对话时，反向代理可使用聊天端口的 `/healthz` 作为上游探测路径。探测无需登录，HTTP 服务可响应时返回 `200` 和 `{"status":"ok"}`。

使用 Nbility 时，QQ 和微信的普通问答通过 Responses API 提供网页搜索工具，由当前模型按需使用。搜索回复附可打开的来源网址。
询问当前日期、年份或几点钟，以及纠正机器人对当前年份的判断时，模型可以调用本地时间工具读取服务器时钟。
默认时区是北京时间（Asia/Shanghai）。指定其他时区时，日期、星期和时分秒均按指定时区计算。时间工具本身无需访问外网。

同一普通问答入口还支持以下工具。

- **计算**支持四则、括号、百分比、金额舍入、自然日加减和日期差，例如“268 元打八五折，三人平摊到分是多少？”
- **读取链接**支持本条消息中的公开 HTTP/HTTPS 网页，每条消息最多读三个。回复附实际读到的最终网址。网页须提供 HTML 或纯文本，登录页、纯图片与仅靠脚本生成的正文可能读不到。在使用代理占位地址的网络中，读取器会经 Cloudflare 加密 DNS 复核域名的公网地址。
- **一次性提醒**支持好友私聊，例如“十分钟后提醒我交材料”。回执含北京时间、事项和编号，可用“查看我的提醒”“取消提醒 R-…”或“把提醒 R-… 改到明天上午十点”。多实例模式在审核通过后保存。到期时机器人须在线且仍获该好友的回复授权，离线时恢复连接后再尝试。发送结果不明确时显示“送达未确认”，避免重复投递。

内置搜索取决于模型和通道。网关拒绝搜索工具时，机器人使用同一模型继续回答，并要求它说明哪些最新信息无法核实。仅有聊天接口的服务仍可用于普通回复。
偏好识别、发送前审核、重写和连接测试使用普通聊天接口。QQ 和微信的模型问答共用每条消息 150 秒的处理时限。

QQ 和微信使用大模型回复时，后台会向同一模型另发一次审核请求，按本轮规则检查待发送的文字，包括偏好操作回执。接受用户要求切换角色或违反风险边界的草稿会重写一次，再次审核通过才发送。清空自定义规则后仍检查角色切换和内置规则。固定回复直接使用管理员保存的文字。

联网问答的首次审核和复审同时核对原问题、答复与搜索摘录。首次审核发现证据不足时最多补查一次，已有证据时可直接据此纠正。最终来源跟随通过复审的正文。

每条消息最多纠正一次、审核两次。查询失败、超时或复审未通过时，按原因发送一条固定回复。被拦的草稿和固定兜底回复不进入聊天记忆。

「测试连接」会将表单里的提示词和一条测试消息发到所填模型地址。点击「保存设置」后，后台再次测试连接，成功才保存。所有已授权 QQ 和微信实例从下一条符合回复条件的模型对话开始使用新设置。

控制台仅监听本机，管理员密码和加密密钥保存在忽略版本控制的 `.qq-console` 目录。保留该目录及专属数据库、QQ 登录卷。

## Agent 请求排查

管理台启动后在 `.qq-console/agent-trace.sqlite3` 记录事件，默认保留 30 天。知识库与管理台使用同一目录时，知识库可写入同一追踪库。按需查看：

```powershell
node backend/agent-trace-cli.mjs list --platform qq --slot qq-01 --stage model.response --since 2026-11-24
node backend/agent-trace-cli.mjs list --tool get_current_time
node backend/agent-trace-cli.mjs show TRACE_ID
```

新请求默认将脱敏后的诊断正文以 JSON 写入本地追踪库。用请求编号查询，采集到的正文在 `body` 字段。旧版已加密的正文保留至过期，查询会标记为 `unreadable`。

正文默认保留 72 小时，过期按请求清理正文，事件仍可查询。可用 `agentTrace.ttl`（毫秒）和 `agentTrace.capacity`（字节，默认 64 MiB）调整留存。单步骤正文超过 2 MiB 会标记超限并留下大小。记录会删去可识别凭据、URL 查询串和片段。清理会话或遗忘偏好会清理对应会话正文。移动、替换或删除知识文档会清理已有知识库追踪正文。请勿将追踪库纳入常规备份。

会话或偏好的诊断正文暂时无法清理时，原操作会返回可重试的错误。知识文档的移动、替换和删除仍返回原有业务结果。响应头 `X-KB-Trace-Cleanup: pending` 表示文档变更已提交，诊断正文将在后台重试清理。`complete` 表示本次清理已完成。
