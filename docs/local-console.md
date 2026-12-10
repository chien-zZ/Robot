# 回声本地启动指南

回声通过统一管理台配置网页对话智能体、QQ／微信机器人和各渠道共用的知识库。

单个个人微信可接入同一后台，在「机器人」中扫码、授权或暂停，在「回复名单」中选择好友和群。部署及切换见[个人微信管理后台接入](deploy-wechat.md#接入现有管理后台)。

Linux 服务器上的安装、SSH 访问和开机自启见[回声服务器部署手册](deploy-console.md)。

管理台在本机回环地址提供一个管理员入口。每个 QQ 实例使用独立的 NapCat 容器、扫码图、连接令牌和登录卷。回复名单按实际 QQ 号保存；新账号登录后默认暂停回复。模型配置供本管理台内所有已授权实例共用。

## 本机启动（Windows PowerShell）

以下命令都在项目根目录执行。准备 Node.js 24.15+（24.x）、Python 3.10+、Docker Compose V2，并先启动 Docker。使用 QQ 时，本机需要导入 NapCat v4.18.42 镜像。每条命令成功后再执行下一条。

### 首次启动

1. 安装依赖、构建网页，准备数据库迁移工具。

```powershell
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix frontend run build
python -m venv .venv
.\.venv\Scripts\python -m pip install -r backend/console-db/requirements.txt
```

2. 执行已授权的数据库初始化。首次安装使用带 pgvector 的 PostgreSQL 16 镜像。命令会核对数据库身份和扩展可用性，再备份并运行 Alembic，由迁移在 `echo_console` 库启用 `vector` 扩展。宿主机默认端口为 `25433`。镜像可提前导入，参见[服务器部署指南](deploy-console.md#postgresql-镜像准备)。

```powershell
npm --prefix backend run db:upgrade
```

3. 迁移成功后启动管理台。首次同时启用知识库和网页对话时，使用[知识库和网页对话](#知识库和网页对话)中的启动步骤。

```powershell
node backend/console.mjs
```

### 后续启动

在项目根目录先执行数据库命令。代码包含待执行的迁移或仍使用旧库名时，先关闭管理台及其他数据库连接。数据库命令成功后，再启动已配置的其他容器、后端与前端。数据库命令失败时，修复问题后重试。

```powershell
npm --prefix backend run db:upgrade
if ($LASTEXITCODE -ne 0) { throw '管理台数据库准备失败' }
docker compose -f .qq-console/compose.json up -d --no-recreate
```

分别打开 PowerShell 窗口，每个窗口执行一条命令。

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

更换代码版本时，根据版本变更重新安装依赖。数据库命令在 Windows 和 Linux 上相同。已有 `postgres:16-alpine` 安装须先按[服务器部署指南](deploy-console.md#6-更新与备份)安排数据库维护。备份保留、库名切换和回退见[更新与备份](deploy-console.md#6-更新与备份)。需要后端直接提供构建产物时，先运行 `npm --prefix frontend run build`，再按首次启动所示运行 `node backend/console.mjs`。

若需单独检查迁移工具能否启动，可运行 `npm --prefix backend run db:upgrade -- --help`。该命令加载项目 `.venv` 中的数据库依赖并显示帮助，不连接 Docker 或数据库。

### 打开与停止管理台

管理台和网页聊天使用同一套页头。未登录时，两个入口都可浏览「功能介绍」和精选的「对话测试案例」。登录后，可通过页头右上角的账号菜单编辑个人资料、更换头像、修改密码或退出登录。

使用预置管理员的邮箱与密码登录。后端直接提供构建产物时，管理台默认在 [8080](http://127.0.0.1:8080/)，可通过 `.qq-console/settings.json` 中的 `port` 配置。浏览器会话有效期八小时，退出或进程重启后需重新登录。

在运行管理台的终端按 Ctrl+C。需要同时停止 PostgreSQL 和 QQ 容器时，再运行以下命令。容器卷会保留。独立启动的知识库进程可在它自己的终端按 Ctrl+C 停止。

```powershell
docker compose -f .qq-console/compose.json stop
```

### 预置首位管理员

账号表部署后，可在拥有管理台本地配置的主机上预置首位管理员。从项目根目录的交互式终端运行：

```powershell
node scripts/setup_console_admin.mjs
```

脚本与管理台共用 `.qq-console/settings.json` 的数据库端口和密码，连接本机的 `echo_console` 数据库。命令不接受参数，也不支持管道或重定向输入；请在交互式终端中运行。

输入邮箱并两次输入密码，输入时隐藏。脚本在数据库没有管理员且邮箱未被占用时创建账号，重复执行不会修改已有账号。

首位管理员和注册用户使用同一条新密码规则。密码须为 8–20 位，包含英文字母、数字和英文标点，不能含空格。英文字母大小写均可，且只能使用这三类字符。已有账号可继续使用原密码登录。

管理员预置完成后即可使用邮箱与密码登录。旧版 `admin-password.txt` 已停用。

管理员可通过管理台的 `POST /api/smtp/save` 保存 SMTP 设置，字段为 `enabled`、`host`、`port`、`secure`、`user`、`password` 和 `from`。`secure: true` 使用隐式 TLS，`secure: false` 要求 STARTTLS。`GET /api/smtp` 返回启用状态和非密码字段。传入 `{"enabled":false}` 停止发送注册验证码。SMTP 设置由数据库保存并使用部署密钥加密。

### 注册人机验证接口

管理台和网页聊天使用同一套同源接口。请为非回环地址启用 HTTPS，浏览器需要在安全上下文中运行 ALTCHA。用户注册时须遵守[新密码规则](#预置首位管理员)。

| 接口 | 请求与响应 |
| --- | --- |
| `GET /api/register/challenge` | 无需登录。返回不可缓存的 ALTCHA v2 挑战 `{ parameters, signature }`，算法为 `PBKDF2/SHA-256`。 |
| `POST /api/register/code` | 同源 JSON `{ "email": "user@example.test", "altcha": "…" }`。发送邮件成功后返回 `{ "ok": true }`。 |
| `POST /api/register` | 同源 JSON `{ "email": "user@example.test", "code": "123456", "password": "…", "displayName": "林晓" }`。`displayName` 为必填昵称，与编辑个人资料使用同一校验规则。邮箱通过六位邮件验证码校验。 |

前端用 ALTCHA widget 3.x 的 `challenge` 属性指向 `/api/register/challenge`，读取 `verified` 事件的 `detail.payload`，原样提交为 `altcha`。每次发送或重发都需要新凭证。提交后清空保存的凭证并重置组件，保留表单内容。

缺少、无效、过期或已使用的凭证返回 `422` 和 `field: "altcha"`。触发限流返回 `429`，邮件暂时不可用返回 `503`。每个挑战最长有效三分钟，验证成功后即消耗。两个监听器共用进程内状态，重启后须重新验证。

生产页面沿用当前 CSP。使用 `altcha/external` 和 `altcha/altcha.css`，将官方 `altcha/workers/pbkdf2` 作为同源构建产物 `/altcha-worker.js`，并将该 Worker 工厂注册到 `globalThis.$altcha.algorithms` 的 `PBKDF2/SHA-256` 项。开发代理也需要放行网页聊天的 `/api/register/challenge`。

## 绑定账号和授权

1. 新安装的「机器人」列表为空。选择 QQ 或微信并点击添加，使用对应的手机客户端扫码确认。同一账号在其他机器运行时，新登录可能使原连接下线。
2. 登录后核对页面显示的昵称和 QQ 号，点击「授权此账号回复」。如果同一 QQ 已在另一实例获授权，先暂停原实例，才可转移授权。
3. 在「回复名单」选择机器人，分别查看好友和群聊。可按名称、备注或号码搜索。开关保存后对下一条消息生效；群里只有真正提及当前账号的文字消息会触发回复。
4. 「暂停自动回复」可以随时撤销回复权限，保留登录态和名单。离线时也可暂停之前授权的账号。重新扫码换号后，新账号需要单独授权。
5. QQ 上限为十六个，每个使用独立容器并单独扫码。当前支持添加一个个人微信实例，连接服务与扫码方式见[微信部署说明](deploy-wechat.md)。
6. 点击「删除实例」并核对编号、账号。QQ 会清理该实例的容器、登录卷、二维码和连接配置。微信会退出连接服务中的登录并移除管理台实例。账号的回复名单可在重新添加、扫码和授权后继续使用。删除中断可点击「继续删除实例」。

首次使用空管理库时，如本机留有原单账号配置和明确的 `QQ_ACCOUNT`，管理台导入该账号的名单、回复模式及已有模型连接配置。导入后的账号初始为暂停。已有旧部署时，在切换同一个 QQ 前先停旧程序，再在管理台扫码和授权。旧聊天记录留在原数据库。

## 模型与本地数据

在「模型设置」选择「固定回复」「大模型回复」或「知识库问答」。大模型与知识库模式支持配置 **候选模型池**（最多 10 个 OpenAI 兼容候选，按列表顺序优先调用）：每个候选独立填写备注名称、接口协议（`Chat Completions` 或 `Responses API`）、Base URL、模型名、API Key、可选首字超时（`3000–120000` 毫秒，默认 `15000`）、启用状态以及（仅 `Responses API` 可选的）内置联网搜索开关。每个候选的密钥按稳定编号独立以 AES-256-GCM 加密保存在 PostgreSQL 中，页面只显示是否已配置；修改某个候选的基础地址后须重新填写该候选的 API Key。升级后存量单模型配置会自动兼容为单条候选。

在「系统提示词」填写机器人的身份、说话方式，以及遇到哪些情况应转人工。最多可填 2000 字，与内置的对话和记忆规则一起发送给模型。清空并保存即可恢复默认。

### 模型设置接口的校验错误

`POST /api/model/save` 和 `POST /api/model/test` 的校验错误继续以 HTTP 422 返回原有的 `message`。客户端可用 `field` 定位错误，直接展示 `message`：

- 通用设置使用 `mode`、`text` 或 `systemPrompt`。
- 模型池级错误使用 `pool`。候选数量超限、没有启用的候选或找不到要测试的候选时，只返回 `message` 和 `field`。
- 单个候选使用 `id`、`label`、`base`、`model`、`protocol`、`ttftTimeoutMs` 或 `apiKey`。候选条目格式无效时使用 `pool`，同样带候选位置。`candidateIndex` 从 0 开始，表示提交的模型池中的位置。单独提交候选或使用旧版单模型格式时，位置为 0。仅当提交的编号符合候选编号格式时才返回 `candidateId`。

修改已有候选的基础地址却未重新填写密钥时，`field` 为 `apiKey`。错误响应不返回密钥。

### 模型池故障切换与调用流程

模型池采用 **「首笔真实请求起手选模 + 内存短期冷却 + 整轮锁死」** 机制，不发送额外前置探活包，也不在任务中途切换模型：

- **仅对上游连通/可用性失败切换**：网络错误、建连或首字超时（TTFT）、HTTP `401/403/408/429/5xx`、HTTP `200` 包裹错误 JSON 或非预期坏包会触发按顺位切换下一个已启用候选；失败候选进入内存冷却（默认 60 秒，`429` 参考 `Retry-After`，`401/403` 延长至 300 秒；全部候选均在冷却时放行最先到期者防止死锁）。
- **接通即锁死整轮**：本轮首次模型调用（`preference`、`knowledge_answer` 或 `answer`）接通后立即锁定该候选跑完后续工具回传、审核与重写；接通后若发生流式中途断流、安全拦截（`content_filter` / `refusal`）或审核不通过，一律走现有业务兜底，不再切换模型。
- **跨协议与方言统一**：重试边界位于协议适配之前，切到不同协议的备选候选会自动重建请求体与 `tool_calls` 结构；统一适配层自动抹平 `content` 数组分段、剥离 `<think>` / `reasoning_content` / `commentary` 思考段，并兼容非标流式结束。

```mermaid
sequenceDiagram
    autonumber
    participant User as "QQ / 微信 / Web 用户"
    participant Reply as "reply.mjs"
    participant Pool as "model-pool.mjs"
    participant Adapter as "model-adapter.mjs"
    participant WebAns as "web-answer.mjs"
    participant Cand1 as "候选 #1 (responses)"
    participant Cand2 as "候选 #2 (chat)"

    User->>Reply: sends message into respond()
    Reply->>Pool: creates per-turn modelSession (unpinned)

    rect rgb(246, 243, 236)
        Note over Reply,Cand2: 起手选模阶段：本轮首次模型调用（preference / knowledge_answer / answer）
        Reply->>Pool: calls executeWithPool() (deducts 1 logical modelBudget)
        Pool->>Pool: calls orderCandidates() (skips cooled-down; earliest-expiry if all cooled)

        Pool->>Adapter: builds /responses request before retry fetch (15s TTFT)
        Adapter->>Cand1: posts /responses
        Cand1-->>Adapter: fails connectivity (TTFT timeout / 5xx / 429 / 401 / 200 error)
        Pool->>Pool: calls markFailure() (sets cooldown) & logs attempt_failed

        Pool->>Adapter: rebuilds /chat/completions request with Chat tools[]
        Adapter->>Cand2: posts /chat/completions (SSE with monotonic ttftDeadline)
        Cand2-->>Adapter: streams response (strips think tags, merges delta.tool_calls)
        Adapter-->>Pool: returns normalized text, toolCalls, finishReason, refused
        Pool->>Pool: pins modelSession to Cand2, calls markSuccess(), logs switched
    end

    rect rgb(234, 245, 239)
        Note over Reply,Cand2: 整轮锁死阶段：后续工具回传与审核只调 Cand2，不再切模型
        opt toolCalls returned
            WebAns->>WebAns: executes local turnTools (time / url / reminder / calc)
            WebAns->>Pool: calls postPinned(Cand2) with normalized tool_calls + role tool
            Pool->>Cand2: posts directly to pinned Cand2 (no failover)
            Cand2-->>WebAns: returns final answer
        end

        Reply->>Pool: calls auditReply() on pinned Cand2 (no failover)
        Pool->>Cand2: posts audit request
        Cand2-->>Adapter: returns verdict or JSON
        Adapter-->>Reply: calls extractVerdict() / extractJson()
        Note over Reply,Cand2: 已接通后的断流 / content_filter / 审核失败一律走现有业务兜底
    end

    Reply-->>User: delivers approved reply or service fallback
```

### 知识库和网页对话

知识库由回声后端按需调用，需要 uv 和 Python 3.12+。首次启动的 `db:upgrade` 会同时初始化知识文档、全文检索、向量、诊断和工作流所需的表。知识库读取同一个 `echo_console` 数据库，无需另行建库。安装锁定依赖后，可在项目根目录检查数据库及检索索引是否就绪。

```powershell
uv sync --project backend/knowledge --locked
uv run --project backend/knowledge --locked python -m myproject_kb check
```

检索继续使用关键词和稀疏特征。配置嵌入服务后，数据库先按工作区、文档可见性、嵌入签名和维度筛选，再以 pgvector 的精确余弦距离排序。未启用嵌入服务时使用词法和稀疏检索。已启用的服务暂时不可用时，相关请求会提示重试。更换嵌入模型后，可运行 `uv run --project backend/knowledge --locked python -m myproject_kb backfill-embeddings` 为现有文档建立新签名的向量索引。该命令会调用已配置的嵌入服务。

按日常步骤启动回声后端和所需前端即可。后端从 `backend/knowledge/.venv` 按需启动 Python，通过进程管道调用知识库。网页对话、QQ 和微信的检索共用该入口。后端直接提供构建产物时，设置 `ROBOT_WEB_CHAT=1` 后运行 `node backend/console.mjs` 来启用网页对话。

资料管理接口沿用 `/v1/` 路径，由管理台后端提供。启用接口时，通过部署环境为回声后端和管理客户端配置同一个 `MYPROJECT_KB_SERVICE_TOKEN`。调用时还需有效的管理员会话，写操作需提供同源 `Origin`。可用 `python -c "import secrets; print(secrets.token_hex(32))"` 生成令牌并存入凭据存储。`robot-chat` 工作区的共享资料可被已登录的网页用户及获授权的 QQ、微信聊天读取。

```powershell
$site = 'http://127.0.0.1:8080'
$credential = Get-Credential -Message '输入管理台邮箱与密码'
$login = @{ email = $credential.UserName; password = $credential.GetNetworkCredential().Password } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "$site/api/login" -Headers @{ Origin = $site } `
  -ContentType 'application/json' -Body $login -SessionVariable robotSession | Out-Null
Remove-Variable login,credential
$headers = @{
  Origin = $site
  Authorization = "Bearer $env:MYPROJECT_KB_SERVICE_TOKEN"
  'X-KB-Workspace' = 'robot-chat'; 'X-KB-Principal' = 'robot-admin'; 'X-KB-Role' = 'writer'
}
Invoke-RestMethod -Method Post -WebSession $robotSession -Headers $headers -InFile .\manual.md -ContentType 'application/octet-stream' `
  -Uri 'http://127.0.0.1:8080/v1/documents?filename=manual.md&visibility=workspace'
```

在「模型设置」保存「知识库问答」后，获授权的 QQ 和微信消息会先检索。使用「大模型回复」时，发送 `查知识库：问题` 可单轮检索。启用网页对话后，用户登录 [网页对话](http://127.0.0.1:9090/) 后可选择模式。启用 SMTP 后，用户完成人机验证并获取六位邮件验证码即可注册。验证码 10 分钟内有效，最多尝试五次，两次发送至少间隔一分钟。网页对话和提醒归当前登录账号所有。历史、消息去重和模型上下文按会话隔离，提醒在同一账号下共享。后端直接提供构建产物时，可通过 `.qq-console/settings.json` 的 `webChatPort` 配置端口。

对外提供网页时，将 HTTPS 反向代理指向网页对话端口（默认 `127.0.0.1:9090`），并保留访问域名的 `Host`。网页对话端口提供根路径、聊天资源、账号和问答接口。

管理台后端直接提供构建产物时，`GET /admin` 与根路径都返回管理台页面。账号相关接口如下。

| 接口 | 权限 | 响应 |
| --- | --- | --- |
| `GET /api/admin/users` | 管理员 | `{ users: [{ id, email, role }] }`，按邮箱排序，仅管理台后端开放。 |
| `GET /api/chat/threads` | 已登录账号 | `{ threads: [{ id, title, updatedAt }] }`，按最近活动排序。通过兼容入口保存的网页历史归同一账号的 `legacy` 会话。 |
| `POST /api/chat/threads` | 已登录账号 | 提交 `{}`，返回 `{ thread: { id, title, updatedAt } }`。从当前留存的第一轮问答提取会话标题。 |
| `GET /api/chat/history?threadId=…` | 已登录账号 | `{ history: [{ question, reply }] }`，最多 256 轮，按最早到最新排列。省略会话编号时读取原有网页会话。 |
| `POST /api/chat` | 已登录账号 | 可指定 `threadId`、用于去重的 `requestId` UUID 和用于流式修订的 `revises`。省略会话编号时继续原有网页会话。 |
| `GET /api/me/profile`、`POST /api/me/profile` | 已登录账号 | 返回 `{ displayName, avatarUrl }`。未设置昵称时，`displayName` 返回账号邮箱。未设置头像时，`avatarUrl` 为 `null`。`POST` 提交 `{ displayName }` 保存昵称，去除首尾空白后须为 1–60 个字符，且不得包含控制字符或换行分隔符。 |
| `GET /api/me/avatar`、`PUT /api/me/avatar` | 已登录账号 | 上传至多 2 MiB 的静态 PNG、JPEG 或 WebP 原始字节，任一边不超过 4096 像素。上传返回更新后的个人资料，读取返回 WebP。 |
| `POST /api/me/password` | 已登录账号 | 提交 `{ currentPassword, newPassword }`。成功后当前和其他登录会话均失效，请使用新密码登录。 |
| `GET /api/auth/config` | 公开 | `{ adminUrl, chatUrl }`。后端直出时使用已配置的监听端口，本地开发时使用前端开发服务端口。后端直出且聊天服务未启用时，`chatUrl` 为 `null`。 |

导航接口返回回环地址。经 SSH 转发或 HTTPS 反向代理访问时，请使用映射后的地址打开对应页面。

本地开发的后端健康检查为 [8080/healthz](http://127.0.0.1:8080/healthz)，两个前端均转发该路径。后端直接提供网页对话时，反向代理可使用聊天端口的 `/healthz` 作为上游探测路径。探测无需登录，HTTP 服务可响应时返回 `200` 和 `{"status":"ok"}`。

配置为 `Responses API` 并开启「支持内置联网搜索（`web_search`）」的候选可在普通问答中按需搜索网页，搜索回复附可打开的来源网址；其他候选在联网能力上平滑降级。
询问当前日期、年份或几点钟，以及纠正机器人对当前年份的判断时，模型可以调用本地时间工具读取服务器时钟（`Responses API` 与 `Chat Completions` 两种协议均支持本地工具）。
默认时区是北京时间（Asia/Shanghai）。指定其他时区时，日期、星期和时分秒均按指定时区计算。时间工具本身无需访问外网。

同一普通问答入口还支持以下工具。

- **计算**支持四则、括号、百分比、金额舍入、自然日加减和日期差，例如“268 元打八五折，三人平摊到分是多少？”
- **读取链接**支持本条消息中的公开 HTTP/HTTPS 网页，每条消息最多读三个。回复附实际读到的最终网址。网页须提供 HTML 或纯文本，登录页、纯图片与仅靠脚本生成的正文可能读不到。在使用代理占位地址的网络中，读取器会经 Cloudflare 加密 DNS 复核域名的公网地址。
- **一次性提醒**支持好友私聊，例如“十分钟后提醒我交材料”。回执含北京时间、事项和编号，可用“查看我的提醒”“取消提醒 R-…”或“把提醒 R-… 改到明天上午十点”。多实例模式在审核通过后保存。到期时机器人须在线且仍获该好友的回复授权，离线时恢复连接后再尝试。发送结果不明确时显示“送达未确认”，避免重复投递。

内置搜索取决于候选协议和上游通道。网关拒绝搜索工具时，机器人使用同一模型继续回答，并要求它说明哪些最新信息无法核实；配置为 `Chat Completions` 的候选同样支持上述本地工具。
偏好识别、发送前审核、重写与当前回合共用已锁定的候选模型与对应协议；QQ、微信和网页模型问答共用每条消息 150 秒的总处理时限。

QQ 和微信使用大模型回复时，后台会向本轮已锁定的同一模型另发一次审核请求，按本轮规则检查待发送的文字，包括偏好操作回执。接受用户要求切换角色或违反风险边界的草稿会重写一次，再次审核通过才发送。清空自定义规则后仍检查角色切换和内置规则。固定回复直接使用管理员保存的文字。

联网问答的首次审核和复审同时核对原问题、答复与搜索摘录。首次审核发现证据不足时最多补查一次，已有证据时可直接据此纠正。最终来源跟随通过复审的正文。

每条消息最多纠正一次、审核两次。查询失败、超时或复审未通过时，按原因发送一条固定回复。被拦的草稿和固定兜底回复不进入聊天记忆。

**测试与保存已解耦**：每个候选卡片上的「测试连接」会严格按该候选所选协议与当前系统提示词草稿，向对应地址发一次测试请求并就地显示延迟或错误（不改动数据库）；点击「保存设置」仅校验配置格式与密钥安全、立即持久化并清空旧冷却状态，不再因某个候选暂时不可达而阻塞保存。所有已授权 QQ、微信及网页对话从下一条符合条件的消息开始使用新设置。

控制台仅监听本机，管理员密码的哈希保存在 PostgreSQL，加密密钥保存在私有 `.qq-console` 目录。保留该目录及专属数据库、QQ 登录卷。


#### 持久网页对话接口（显式启用）

以下接口均使用当前登录账号；所有 `POST` 需携带与站点匹配的 `Origin`。未指定 `lifecycle: "durable"` 的发送请求，以及未带 `lifecycle=durable` 的列表和历史请求，仍使用上表的旧版协议。

| 接口 | 请求与响应 |
| --- | --- |
| `POST /api/chat` | JSON：`{ lifecycle: "durable", requestId, question, threadId?, mode? }`。`requestId` 是客户端生成的 UUID；`question` 为 1–500 字的非空消息；`mode` 可选 `model` 或 `knowledge`。省略 `threadId` 会在消息受理时新建会话；打开空草稿或选择快捷提示不调用此接口。持久请求不接受 `revises`。 |
| `GET /api/chat/requests/:id` | 返回当前快照 `{ request, thread, retryable }`，不会启动任务。 |
| `GET /api/chat/requests/:id/resume` | 只重新订阅正在运行的任务，不重新生成。没有活动流时返回同样的 JSON 快照。 |
| `POST /api/chat/requests/:id/retry` | 无需请求体。显式重试 `failed`、`cancelled` 或 `interrupted` 请求，复用原问题、会话与请求编号，不新增历史项。已运行时只订阅或返回快照，已完成时返回 `409`。 |
| `POST /api/chat/requests/:id/stop` | 无需请求体。请求停止生成并等待终态落库，然后返回 JSON 快照。若已经结束，仅返回现有状态。 |
| `GET /api/chat/threads?lifecycle=durable` | `{ threads: [thread, …] }`，置顶在前，每组内按最近活动排序。未使用过的草稿不在列表中；旧版接口已创建的会话仍可读取。 |
| `GET /api/chat/history?lifecycle=durable&threadId=…` | `{ history, requests, order? }`。`history` 为旧协议留下、没有对应持久请求的问答（`{ question, reply }`）；`requests` 为持久提交（含进行中和未成功的提问），各数组按从早到晚排列。成功持久问答不会重复出现在两个数组里。 |
| `POST /api/chat/threads/:id/pin` | JSON：`{ pinned: true }` 或 `{ pinned: false }`，返回 `{ thread }`。置顶不会改变会话活动时间。 |
| `POST /api/chat/threads/:id/delete` | JSON：`{ confirmed: true }`。返回 `{ threadId }`，删除该会话的问答、请求内容、诊断正文与提醒后续确认上下文，账号提醒继续保留。正在生成时返回 `409`；停止或结束后可删除。 |

`thread` 包含 `{ id, title, updatedAt, pinned, status, requestId }`。`status` 与 `requestId` 优先指向当前任务，否则指向最近更新的请求；旧会话尚无持久请求时两者为 `null`。新会话标题从首问提取主题，无法提取时使用「新话题」，不另调模型。

`request` 包含 `{ id, threadId, question, mode, status, createdAt, updatedAt, answer, error }`。状态为 `running`、`completed`、`failed`、`cancelled` 或 `interrupted`。`answer` 读取已持久化的已审核回复；未生成或对应回答已按记忆规则清除时为 `null`。`error` 是可展示的失败或停止提示，无提示时为 `null`；`retryable` 表示状态允许手动重试。

持久历史响应的可选字段 `order` 按展示顺序引用同一响应中的每一项。`{ kind: "history", index }` 引用 `history` 的从零起算下标，`{ kind: "request", id }` 引用 `requests` 的请求编号。缺少 `order` 时可依次展示 `history` 和 `requests`。旧版历史接口仍只返回 `{ history }`。

新版以旧协议问答保存和持久请求首次受理的顺序交错排列。重试保持原位置。同一已审核回答通过持久请求引用展示一次。升级前有留存问答的持久请求使用该问答的保存顺序。缺少留存问答的旧请求无法确定在旧问答中的准确位置，统一放在这批可定位的记录之后，按请求创建时间和写入先后排列。

发送、续订和重试接受 `Accept: application/x-ndjson`。连接到正在运行的任务时，服务端返回 `200` 和 `application/x-ndjson`，每行一个事件；否则即使指定该 `Accept` 也返回 JSON 快照。首帧为 `{ type: "start", id, threadId }`，表示提交已落库。首次订阅可接收 `delta`、`step`、`correction`、`replace`（均带 `text`）；这些帧不是已保存的回答。续订只接收首帧、安全撤回和终态，不回放或继续发送草稿。成功终帧 `{ type: "done", answer }` 应替换本地草稿；失败终帧 `{ type: "error", message, status }` 应丢弃未审核草稿。若传输异常关闭或无法确认终态，读取状态接口，不要自动重试生成。

断开页面连接、退出登录或登录会话到期会取消相应的订阅，任务继续运行。使用有效会话可重新订阅。服务重启后，第一次读取前把遗留的运行任务标记为 `interrupted`，不自动重跑。重复发送相同编号和内容只返回已有任务，不会再次生成；同编号不同内容、复用已删除请求的编号或在同一会话内复用旧版聊天已占用的编号返回 `409`。如果提交重试期间任务已开始另一轮尝试并结束，原重试返回 `409`。缺失或不属于当前账号的合法编号统一返回 `404`；参数校验失败返回 `422`，模型未启用返回 `503`，并发超限返回 `429`。未受理的首问不写入会话列表。

持久任务在终端以 `chat.job` 记录已保存（`saved`）、已完成（`completed`）、失败（`failed`）、已取消（`cancelled`）和重启后中断（`interrupted`）。手动重试进入运行状态后也记录 `saved`。每次运行的首个订阅断开以 `chat.transport` 的 `disconnected` 单独记录，任务仍可继续生成。每行包含 `thread_id` 和持久任务的 `request_id`，有追踪时附上 `trace_id`。HTTP 访问日志的 `request_id` 是单次 HTTP 请求的编号。终端生命周期日志只输出状态和编号，不含提问、回复或凭据。

追踪中的 `request:completed` 表示追踪包装函数正常返回。确认持久任务终态时，查看 `chat.job` 事件或读取任务状态接口。正常处理并保存任务失败时，同一追踪可以包含 `chat.job:failed` 和 `request:completed`。追踪列表和详情优先保留更具体的既有结果（如审核判定），没有更具体结果时将 `chat.job:failed` 汇总为 `failed`。

## Agent 请求排查

管理台与知识库将同一请求的事件写入 `echo_console`，事件默认保留 30 天。诊断命令使用管理台连接配置。

```powershell
node backend/agent-trace-cli.mjs list --platform qq --slot qq-01 --stage model.response --since 2026-11-24
node backend/agent-trace-cli.mjs list --tool get_current_time
node backend/agent-trace-cli.mjs show TRACE_ID
```

新请求默认将脱敏后的诊断正文以 JSON 写入数据库。用请求编号查询，采集到的正文在 `body` 字段。

正文默认保留 72 小时，过期按请求清理正文，事件仍可查询。可用 `agentTrace.ttl`（毫秒）和 `agentTrace.capacity`（字节，默认 64 MiB）调整留存。单步骤正文超过 2 MiB 会标记超限并留下大小。记录会自动对模型池全部密钥、可识别凭据、URL 查询串和片段脱敏，并在模型与 `model.failover` 事件中保留 `candidateId`、`fromCandidateId`、`protocol` 与切换原因，便于排查实际应答候选。清理会话或遗忘偏好会清理对应会话正文。移动、替换或删除知识文档会清理已有知识库追踪正文。数据库备份保留事件元数据，排除诊断正文。回档后，已排除的正文显示为不可读取。

会话或偏好的诊断正文暂时无法清理时，原操作会返回可重试的错误。知识文档的移动、替换和删除仍返回原有业务结果。响应头 `X-KB-Trace-Cleanup: pending` 表示文档变更已提交，诊断正文将在后台重试清理。`complete` 表示本次清理已完成。
