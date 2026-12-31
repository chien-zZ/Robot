# 回声本地启动指南

管理台和网页聊天由同一后端提供，共用登录账号、模型配置与知识库。Linux 部署和 SSH 转发见[服务器指南](deploy-console.md)。

## 本机启动（Windows PowerShell）

在项目根目录执行命令。准备 Node.js 24.15+（24.x）、Python 3.10+、uv 和 Docker Compose V2，启动 Docker。知识库使用 Python 3.12+。每步成功后再继续。

默认配置目录为项目根目录下的 `.echo-console`。已有安装请先核实原配置目录、Compose 项目名和数据卷，按[更新与备份](deploy-console.md#6-更新与备份)准备。若目录不同，在每个终端设置 `$env:ECHO_CONSOLE_DIR = 'D:\部署目录\原配置目录'`，替换为实际绝对路径。目录应包含匹配的 `settings.json` 和 `compose.json`。请勿通过新建空库处理原配置缺失。

### 首次启动

1. 安装依赖、构建网页，准备数据库迁移工具。

```powershell
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix frontend run build
python -m venv .venv
.\.venv\Scripts\python -m pip install -r backend/console-db/requirements.txt
uv sync --project backend/knowledge --locked
```

2. 仅全新安装使用 `--initialize` 允许创建数据库卷。执行已授权的数据库初始化。首次安装使用带 pgvector 的 PostgreSQL 16 镜像。命令会核对数据库身份和扩展可用性，再备份并运行 Alembic，由迁移在 `echo_console` 库启用 `vector` 扩展。宿主机默认端口为 `25433`。镜像可提前导入，参见[服务器部署指南](deploy-console.md#postgresql-镜像准备)。

```powershell
npm --prefix backend run db:upgrade -- --initialize
```

3. 检查索引，再在交互式终端[预置首位管理员](#预置首位管理员)，然后启动。

```powershell
uv run --project backend/knowledge --locked python -m myproject_kb check
node scripts/setup_console_admin.mjs
node backend/console.mjs
```

4. 用预置管理员的邮箱和密码从[管理台入口](http://127.0.0.1:8888/)或[网页聊天入口](http://127.0.0.1:9090/)登录。进入聊天页后，从右上角的账号菜单选择「管理后台」。
5. 在「模型设置」保存可用的候选和「大模型回复」或「知识库问答」。首次安装时模型尚未配置，启用前网页问答返回 HTTP 503。回到网页聊天提问并追问，再刷新核对历史。用管理台的知识库页面上传测试资料，验证预览及问答引用。

### 后续启动

在项目根目录运行以下命令。若需迁移或切换库名，请先停止后端和其他数据库连接。

```powershell
npm --prefix backend run db:upgrade
if ($LASTEXITCODE -ne 0) { throw '管理台数据库准备失败' }
node backend/console.mjs
```

开发时可以在数据库准备完成后改用以下三个开发进程，先停止占用相同端口的生产进程。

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
# 网页聊天前端终端
npm --prefix frontend run dev -- --app chat
```

从管理台根路径 `http://127.0.0.1:5173/` 或网页聊天入口 `http://127.0.0.1:9090/` 完成登录后，所有账号都先进入网页聊天。已登录的管理员访问 `5173/` 也会进入聊天页。

两套前端都代理到 `127.0.0.1:8888`，后端在同一个端口处理管理台 API 和 `/api/chat`。端口固定，占用时对应命令在当前 Shell 报错并退出。每个窗口实时显示本进程日志，按 Ctrl+C 停止当前进程。前端源码变化后自动重新构建，刷新网页即可。

更换代码版本时，根据版本变更重新安装依赖。数据库命令在 Windows 和 Linux 上相同。已有 `postgres:16-alpine` 安装须先按[服务器部署指南](deploy-console.md#6-更新与备份)安排数据库维护。备份保留、库名切换和回退见[更新与备份](deploy-console.md#6-更新与备份)。需要后端直接提供构建产物时，先运行 `npm --prefix frontend run build`，再按首次启动所示运行 `node backend/console.mjs`。

若需单独检查迁移工具能否启动，可运行 `npm --prefix backend run db:upgrade -- --help`。该命令加载项目 `.venv` 中的数据库依赖并显示帮助，不连接 Docker 或数据库。

### 打开与停止管理台

管理台和网页聊天使用同一套页头。未登录时，两个入口都可浏览「功能介绍」和精选的「对话测试案例」。登录后，可通过页头右上角的账号菜单编辑个人资料、更换头像、修改密码或退出登录。

正式管理员可从聊天页右上角的账号菜单选择「管理后台」。演示管理员在同一菜单中选择「打开演示管理台」，仅能使用演示功能。普通用户看不到这两个菜单项，直接访问 `/admin` 也会提示「无权访问管理台」。

已登录的正式管理员可直接打开或刷新 `/admin`，继续使用管理台。开发时访问 [5173/admin](http://127.0.0.1:5173/admin)，后端直接提供构建产物时默认访问 [8888/admin](http://127.0.0.1:8888/admin)。

如果 `.echo-console/settings.json` 中的 `port` 是旧版数字 `8080`，同步代码并重启后会直接使用 `8888`，无需修改配置文件或重新初始化。其他有效的自定义端口继续生效。

正式账号的网页登录默认有效 168 小时（7 天），重启后可继续使用。主动退出、管理员强制退出或到期后需重新登录。

在运行管理台的终端按 Ctrl+C。需要同时停止 数据库容器时，再运行以下命令。容器卷会保留。独立启动的知识库进程可在它自己的终端按 Ctrl+C 停止。

```powershell
$state = if ($env:ECHO_CONSOLE_DIR) { $env:ECHO_CONSOLE_DIR } else { '.echo-console' }
docker compose -f "$state/compose.json" stop database
```

### 预置首位管理员

账号表部署后，可在拥有管理台本地配置的主机上预置首位管理员。从项目根目录的交互式终端运行：

```powershell
node scripts/setup_console_admin.mjs
```

脚本与管理台共用 `.echo-console/settings.json` 的数据库端口和密码，连接本机的 `echo_console` 数据库。命令不接受参数，也不支持管道或重定向输入；请在交互式终端中运行。

输入邮箱并两次输入密码，输入时隐藏。脚本在数据库没有管理员且邮箱未被占用时创建账号，重复执行不会修改已有账号。

首位管理员和注册用户使用同一条新密码规则。密码须为 8–20 位，包含英文字母、数字和英文标点，不能含空格。英文字母大小写均可，且只能使用这三类字符。已有账号可继续使用原密码登录。

管理员预置完成后即可使用邮箱与密码登录。旧版 `admin-password.txt` 已停用。

管理员可通过管理台的 `POST /api/smtp/save` 保存 SMTP 设置，字段为 `enabled`、`host`、`port`、`secure`、`user`、`password` 和 `from`。`secure: true` 使用隐式 TLS，`secure: false` 要求 STARTTLS。`GET /api/smtp` 返回启用状态和非密码字段。传入 `{"enabled":false}` 停止发送注册验证码。SMTP 设置由数据库保存并使用部署密钥加密。

### 面试临时通行证

管理库迁移 `0023_temporary_access` 新增通行证、设备会话和审计记录。正式管理员可在管理台签发。访客在管理台或网页聊天的登录页手动输入通行证。每张通行证对应一个独立身份。重新登录后可继续本人的会话、偏好和记忆。

签发时填写名称、备注、角色和有效时长。可用 1、6、12、24、72、168 小时或自定义正整数。默认在签发后七天内首次登录时开始计时。选择立即生效时，从签发时开始计时。多台设备同时首次登录共用同一启用时间、截止时间和聊天身份。

以下接口开放给管理台的正式管理员会话。写操作使用同源 JSON。通行证编号为 UUID。展示、复制通行证及复制分享文案应按实际用途调用 `reveal`，每次调用均记录审计。分享文案包含通行证及手动登录说明。

| 接口 | 请求与响应 |
| --- | --- |
| `GET /api/admin/passes` | 筛选参数为 `q`（名称、备注或掩码末四位）、`role`（`user`、`demo_admin`）、`status`（`pending`、`active`、`expired`、`revoked`）、`offset`、`limit`。返回 `{ passes, nextOffset }`。 |
| `POST /api/admin/passes` | 提交 `{ name, note?, role, hours, activation? }`。名称 1–60 字符，备注最多 500 字符，时长为服务器可表示的正整数小时。`activation` 取 `first_login`（缺省）或 `immediate`。返回 `{ pass }`。 |
| `GET /api/admin/passes/:id` | 返回 `{ pass, events, nextOffset, sessions, usage }`。用 `offset` 和 `limit` 分页读取事件。已删除的通行证可凭原编号查阅审计。 |
| `POST /api/admin/passes/:id/extend` | 提交 `{ revision, hours }`。生效中的通行证从原截止时间增加有效时长。现有设备会话仍遵守八小时上限。返回 `{ pass }`。 |
| `POST /api/admin/passes/:id/reactivate` | 提交 `{ revision, hours }`。已到期的通行证从操作时开始重新计时。访客用原凭证重新登录。返回 `{ pass }`。 |
| `POST /api/admin/passes/:id/revoke` | 提交 `{ revision }`。结束全部设备会话。恢复访问须换发。返回 `{ pass }`。 |
| `POST /api/admin/passes/:id/reissue` | 提交 `{ revision }`。替换凭证并结束原会话，沿用原身份和截止时间。到期后可另行重新启用。返回 `{ pass }`。 |
| `POST /api/admin/passes/:id/delete` | 提交 `{ revision }`。结束会话并从常规列表移除，保留身份与审计。返回 `{ pass }`。 |
| `POST /api/admin/passes/:id/reveal` | 提交 `{ revision, purpose? }`。用途取 `reveal`（缺省）、`copy_code` 或 `copy_text`。待启用和生效的通行证可读取。返回 `{ code, shareText }`。 |

`pass` 包含 `id, name, note, role, activation, revision, maskedCode, status, hours, createdAt, activationDeadline, activatedAt, expiresAt, revokedAt, deletedAt, issuerEmail`。时间为 ISO 8601，尚无对应时间时为 `null`。删除状态为 `deleted`。分页默认 30 条，每页 1–50 条，末页的 `nextOffset` 为 `null`。版本或状态冲突返回 `409 TEMPORARY_ACCESS_STALE`，请重新读取当前状态。字段无效返回 `422` 和 `field`。找不到记录或修改已删除记录返回 `404`。

`events` 每项包含 `id, kind, occurredAt, actorEmail, sessionId, detail, device, ip`，按时间从新到旧排列。登录和退出分别为 `login` 和 `logout`，退出的 `detail.reason` 区分主动退出、替换会话、到期、撤销、换发、删除及服务重启。设备值来自浏览器请求头，IP 来自后端直接连接的对端。代理部署的对端可能是代理。

`sessions` 包含 `total, active, lastLoginAt, lastActiveAt, lastExitAt`。`usage.chat` 包含当前保留的 `threads, requests, completed` 及追踪记录数 `tracedAttempts`。`usage` 另含 `modelAttempts, tokens, estimatedCostCny, localToolDispatches, externalToolAttempts, knowledge`。模型与工具按实际追踪事件计量，知识库计量区分检索 `retrieval` 和复核 `validation`。各 token 指标返回 `{ total, measured }`，未采集时合计为 `null`。费用估算返回人民币 `{ min, max, measured }` 或 `null`。通行证追踪元数据随审计保留，聊天正文保存在访客自己的会话。

#### 登录与权限

两个入口均用同源 `POST /api/login` 提交 `{ code }`。响应沿用会话 Cookie 和账号对象，访客的 `email` 为 `null`，基础账号 `role` 为 `user`。登录响应和 `GET /api/me` 均增加 `temporaryAccess: { id, name, role, expiresAt }`，其中 `id` 为通行证编号，`role` 为 `user` 或 `demo_admin`。访客显示名称可使用 `name`。通行证格式为 `RP` 前缀加四组八位十六进制字符，接受小写或省略连字符。无效凭证统一返回 `401 TEMPORARY_ACCESS_INVALID`，登录沿用正常限流和会话容量约束。

网页从距 `temporaryAccess.expiresAt` 30 分钟内显示到期提示，并通过 `GET /api/me` 获取延期后的截止时间。受保护接口失效时返回 `401`。活动 NDJSON 订阅先收到带 `code` 和 `message` 的 `error` 帧，再结束。登录页可展示服务端原因。错误码包括 `TEMPORARY_ACCESS_EXPIRED`、`TEMPORARY_ACCESS_REVOKED`、`TEMPORARY_ACCESS_REISSUED`、`TEMPORARY_SESSION_EXPIRED`、`TEMPORARY_SESSION_ENDED`。

两种访客角色可操作本人的网页聊天、偏好、提醒及普通任务。访客资料查询和引用使用独立的 `interview-demo` 工作区及当前访客身份。演示资料通过已有的可信资料管理接口发布到该工作区。共享资料对访客可读，私有资料仅对其归属者可读。外部 MCP 工具和差旅工单对访客关闭。访客身份独立于常规账号管理。

演示管理员可读取 `GET /api/demo/config`（`{ modelMode, knowledge, workflows }`）、`GET /api/traces` 和 `GET /api/traces/:traceId`。演示配置只提供模式和能力。追踪列表和详情限制为本人记录，隐藏候选配置标识，其他人的追踪返回 `404`。通行证管理、账号管理、真实模型配置、SMTP、MCP 管理、知识库写入和追踪正文接口仅供正式管理员使用。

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

### 网页差旅草稿授权

差旅演示默认关闭。仅当启动进程的环境变量 `ROBOT_TRAVEL_DEMO` 为 `1` 时启用。默认管理台、网页聊天和知识库工作进程可在差旅执行模块未安装时启动。关闭时可读已有聊天正文，差旅草稿、续办、审批及直接工单接口不可用。重启恢复只结束遗留的聊天运行状态，并保留差旅任务、凭证和待核对的写入结果。

在 PowerShell 启动终端先执行 `$env:ROBOT_TRAVEL_DEMO = '1'`，再按原命令运行后端。使用 systemd 时，为 `echo-console.service` 的覆盖配置添加 `[Service]` 下的 `Environment=ROBOT_TRAVEL_DEMO=1`，重新加载配置并重启服务。关闭时移除设置并重启。独立启动知识库 API 时，在该进程环境中使用同一设置，同时沿用独立工单凭据。网页可以通过 `GET /api/auth/config` 的布尔字段 `travelDemo` 获取服务端状态。

按[数据库初始化步骤](#首次启动)对已授权的 `echo_console` 执行 `npm --prefix backend run db:upgrade`。`0012_travel_bindings` 建立员工绑定，`0013_travel_tasks` 保存任务进度，`0014_travel_resume` 增加补充事件、执行租约和调用用量。启用补充凭证接口前须完成 `0014_travel_resume`。

由有权访问管理台本地配置和数据库的运维人员在项目根目录运行以下命令。将占位符替换为 `console_accounts.id` 中已核对的员工和审批人 UUID。两人须使用不同的账号，且都已启用并完成临时密码修改。

```powershell
$env:ROBOT_TRAVEL_DEMO = '1'
node scripts/setup_console_travel.mjs grant EMPLOYEE_UUID APPROVER_UUID
node scripts/setup_console_travel.mjs revoke EMPLOYEE_UUID
```

相同授权可以重复授予或撤销。更换审批人前先撤销旧授权。授权状态在后续请求和每次工作进程操作时重新读取，无需重启。任一账号停用或需修改临时密码时，关联授权暂停生效。撤销保留已有草稿和聊天记录。

使用已有的知识库服务接口 `POST /v1/documents?filename=travel-policy.md&visibility=workspace`，由可信写入者携带服务凭据及 `X-KB-Workspace: travel-web`、`X-KB-Principal` 和 `X-KB-Role: writer` 上传演示制度。本入口使用独立的 `travel-web` 工作区。私有制度的读取范围由知识库依据员工 UUID 判断。

授权员工登录后，通过同源 `POST /api/chat` 提交 `lifecycle: "durable"`、新的 UUID `requestId`、`mode: "travel_draft"` 和明确的报销办理问题 `question`。员工确认后，原授权中指定的另一账号可通过网页审批接口提交沙箱工单。草稿权限来自服务器侧登记。注册、管理台管理员角色、审批人身份及请求字段均不会授予草稿权限。

管理库迁移 `0013_travel_tasks` 增加任务进度记录。员工可用 `GET /api/chat/requests/{requestId}/travel` 只读查询本人请求，服务重启后原登录仍有效时可直接查询。接口核对原授权编号、工作区和草稿归属。请求不属于本人、授权失效或重新授予时，旧任务返回 `404`。

`status` 为任务状态，等候时统一返回 `waiting`，`waiting_reason` 对应 `input`（补充信息）、`confirmation`（员工确认）、`approval`（待审批）或 `reconciliation`（核对写入结果）。其他任务状态的 `waiting_reason` 为 `null`。`steps[].status` 表示已派发步骤的生命周期，`steps[].outcome` 表示已保存的业务结果，结果未知时为 `null`。`draft_status` 读取差旅草稿表的当前状态，`draft_version` 对应任务记录的草稿版本。快照只提供状态、版本、预算和草稿编号等元数据。

## 模型与本地数据

网页问答仅可选择「大模型回复」（`model`）或「知识库问答」（`knowledge`）。管理员首次启用前，配置中的 `fixed` 表示尚未启用模型，网页问答返回 HTTP 503。

大模型与知识库模式支持配置 **候选模型池**（最多 10 个 OpenAI 兼容候选，按列表顺序优先调用）：每个候选独立填写备注名称、接口协议（`Chat Completions` 或 `Responses API`）、Base URL、模型名、API Key、可选首字超时（`3000–120000` 毫秒，默认 `15000`）和启用状态。每个候选的密钥按稳定编号独立以 AES-256-GCM 加密保存在 PostgreSQL 中，页面只显示是否已配置；修改某个候选的基础地址后须重新填写该候选的 API Key。升级后存量单模型配置会自动兼容为单条候选。

每个候选独立设置推理强度 `reasoningEffort`。可选 `none`、`provider_default`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。字段缺省时为 `none`，旧配置读取时使用该缺省值。选择 `provider_default` 时省略上游推理字段。实际派发按使用的协议设置 `reasoning_effort` 或 `reasoning.effort`。DeepSeek 官方 Chat 接口用 `thinking.type` 控制开关，并将 `minimal` 映射为 `low`、`medium` 和 `xhigh` 映射为 `high`。DeepSeek 官方 Responses 接口沿用相同的强度映射。生成、续答、知识库及审核都采用实际派发候选的设置。

`https://api.nbility.ai/v1` 的 `gpt-6.1-sol` 未配置首字超时时，流式调用等待首个有效输出的默认时限为 60 秒，工具回传后的流式调用也适用。显式配置的首字超时优先。流式空闲超时和非流式审核仍使用各自的时限，并受回合剩余时间约束。

该候选实际使用 Chat Completions 发送请求时，推理力度设为 `none` 会省略 `reasoning_effort`。追踪保留 `requestedEffort: "none"`，记录 `sentEffort: null` 和 `reasoningStatus: "unconfirmed"`。`Responses API` 继续发送 `reasoning.effort`。

在「系统提示词」填写助手的身份、说话方式，以及遇到哪些情况应转人工。最多可填 2000 字，与内置的对话和记忆规则一起发送给模型。清空并保存即可恢复默认。

### 模型设置接口的校验错误

`POST /api/model/save` 和 `POST /api/model/test` 的校验错误继续以 HTTP 422 返回原有的 `message`。客户端可用 `field` 定位错误，直接展示 `message`：

- 通用设置使用 `mode`、`text`、`systemPrompt` 或 `deliveryReviewEnabled`（仅保存时校验）。
- 生成池级错误使用 `pool`，审核池级错误使用 `reviewPool`。候选数量超限、没有启用的候选或找不到要测试的候选时，只返回 `message` 和 `field`。
- 生成候选使用 `id`、`label`、`base`、`model`、`protocol`、`reasoningEffort`、`ttftTimeoutMs` 或 `apiKey`。候选条目格式无效时使用 `pool`，同样带候选位置。`candidateIndex` 从 0 开始，表示提交的模型池中的位置。单独提交候选或使用旧版单模型格式时，位置为 0。仅当提交的编号符合候选编号格式时才返回 `candidateId`。

审核候选字段带 `reviewPool.` 前缀。修改已有候选的基础地址却未重新填写密钥时，生成候选返回 `apiKey`，审核候选返回 `reviewPool.apiKey`。错误响应不返回密钥。

### 普通回合的智能体策略

`GET /api/model` 在原设置中返回完整的 `agentPolicy` 和只读的 `agentPolicyBounds`。数值字段的边界使用 `[最小值, 最大值]`，布尔字段不出现在边界对象中。旧配置缺少策略时返回下表的缺省值。管理员用原有带版本的 `POST /api/model/save` 保存，提交 `revision`、`mode`、`text` 及需要修改的 `agentPolicy` 字段。省略的策略字段保留当前值。只改策略时可省略模型池及旧版单模型字段，已有模型顺序和密钥保持原值。保存成功返回完整设置及新版本。版本冲突返回 `409`，应重新读取设置。校验失败返回 `422`，`field` 为 `agentPolicy` 或 `agentPolicy.<字段名>`。

| `agentPolicy` 字段 | 缺省值 | 范围与用途 |
| --- | --- | --- |
| `toolBatches` | 8 | 1–16，最多受理多少批本地与 MCP 工具提议，每批仍最多 12 项。 |
| `toolDispatches` | 20 | 1–48，每轮本地工具与 MCP 业务调用的派发总数。 |
| `toolDispatchesPerTool` | 10 | 1–48，每个工具使用独立派发计数。 |
| `consecutiveFailures` | 3 | 1–12，每个工具的连续运行故障上限。成功或无数据结束连续故障。 |
| `invalidArgumentsPerTool` | 2 | 1–12，每个工具的无效参数次数上限。 |
| `generationRequests` | 10 | 2–24，按实际模型请求计数，含普通生成的候选切换及协议重试。开启有据收尾时预留一次。 |
| `timeoutMs` | 150000 | 1000–300000 毫秒，普通回合总时限。开启有据收尾时为总结及审核预留时间。 |
| `reuseReads` | `true` | 同一轮内，同一安全读取的参数一致时复用成功结果。持久回合在复用前核对当前授权，MCP 另核对工具批准状态。 |
| `finalizeWithEvidence` | `true` | 达到预算或重复查询无进展且已有依据时，由已锁定的模型和协议进行一次无工具总结。总结仍须通过已启用的交付检查。 |

参数格式校验失败、复用结果和 MCP 握手重试不占业务工具派发次数。关闭复用后，本轮重复读取返回重复提示。某一工具达到上限时暂停该工具，其他仍获授权的工具继续工作。无数据和运行故障分别回传。缺少可用依据、总结被拒或回合取消时沿用现有失败处理。审核额度和差旅办理继续按各自规则执行。

普通回合按实际提交的模型 POST 计次。候选切换、同一候选的协议回退和兼容重试各计一次，已提交但失败、超时或取消的请求也计入。派发前因授权、取消或额度用尽而停止的请求不计。常规作答 `answer`、知识库作答 `knowledge_answer`、偏好判定 `preference` 及工具总结 `tool_summary` 使用生成额度。执行意图复核、清单核对、结果复查、重写与清单修复也使用生成额度。只有最终审核和复审共用独立的 5 次额度。开启有据收尾时，生成额度中的一次专用于有据总结或必要的知识库转交。知识库检索和原文复核各自记录，不占模型或业务工具派发额度。续订沿用原任务，手动重试启用新尝试。

部分查询失败时，答复可保留成功的本地或 MCP 读取结果，并说明其余信息无法核实。首轮转交知识库问答时，可用预留的生成次数形成有原文依据的答复，知识库的语义审核遵循交付审核开关，发送前的原文与权限复核始终执行。

### 模型池故障切换与调用流程

模型池采用 **「首笔真实请求起手选模 + 内存短期冷却 + 整轮锁死」** 机制，不发送额外前置探活包，也不在任务中途切换模型：

- **仅对上游连通/可用性失败切换**：网络错误、建连或首字超时（TTFT）、HTTP `401/403/408/429/5xx`、HTTP `200` 包裹错误 JSON 或非预期坏包会触发按顺位切换下一个已启用候选；失败候选进入内存冷却（默认 60 秒，`429` 参考 `Retry-After`，`401/403` 延长至 300 秒；全部候选均在冷却时放行最先到期者防止死锁）。
- **接通即锁死整轮**：生成和审核分别在本轮首次接通后锁定候选。答复、工具回传、知识库作答和纠正使用生成候选，审核独立选择。普通回合使用智能体策略，审核独立计数。差旅演示的自然语言办理按任务记录意图调用和执行时间。接通后若发生流式中途断流、安全拦截（`content_filter` / `refusal`）或审核不通过，按现有规则结束本轮。
- **跨协议与方言统一**：重试边界位于协议适配之前，切到不同协议的备选候选会自动重建请求体与 `tool_calls` 结构；统一适配层自动抹平 `content` 数组分段、剥离 `<think>` / `reasoning_content` / `commentary` 思考段，并兼容非标流式结束。

```mermaid
sequenceDiagram
    autonumber
    participant User as "网页用户"
    participant Reply as "reply.mjs"
    participant Pool as "model-pool.mjs"
    participant Adapter as "model-adapter.mjs"
    participant WebAns as "web-answer.mjs"
    participant Cand1 as "候选 #1 (responses)"
    participant Cand2 as "候选 #2 (chat)"

    participant Judge as "审核候选"

    User->>Reply: sends message into respond()
    Reply->>Pool: creates per-turn modelSession (unpinned)

    rect rgb(246, 243, 236)
        Note over Reply,Cand2: 起手选模阶段：本轮首次模型调用（preference / knowledge_answer / answer）
        Reply->>Pool: calls executeWithPool() (ordinary generation counts each dispatch)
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
        Note over Reply,Cand2: 生成候选锁定后，后续工具回传与重写只调 Cand2
        opt toolCalls returned
            WebAns->>WebAns: executes local turnTools (time / url / reminder / calc)
            WebAns->>Pool: calls postPinned(Cand2) with normalized tool_calls + role tool
            Pool->>Cand2: posts directly to pinned Cand2 (no failover)
            Cand2-->>WebAns: returns final answer
        end

        opt 开启交付审核
            Reply->>Pool: 按审核用途独立选模
            Pool->>Judge: 发送无工具审核请求
            Judge-->>Adapter: 返回结构化判定
        end
        Adapter-->>Reply: 校验适用检查、引用和回执
    end

    Reply-->>User: delivers approved reply or service fallback
```

### 独立审核接口约定（v1）

本文以本节的分池、计费和判定格式为准。示例见
[合成样本](../backend/tests/review-contract-v1.mjs)，仅测试可导入。生产代码不得读取测试样本或按样本文字分支。

#### 模型设置与连接测试（A、D）

以下接口仅供管理台已登录且无需修改临时密码的正式管理员使用，包括只读的嵌入信息和合成调试。
未登录返回 401。普通用户、临时身份（含演示管理员）、必须先改密的账号和跨源写入返回 403。写入使用同源 JSON，保留原大小限制，响应禁止缓存。
错误至少含 `{message}`。配置响应、错误、追踪和浏览器存储都不得包含密钥、密文或上游原文。提交的新密钥只供本次提交使用，保存时由服务端加密。

- `GET /api/model` 返回 200 和 `{revision,mode,text,systemPrompt,pool,reviewPool,deliveryReviewEnabled,agentPolicy,agentPolicyBounds,base,model,hasKey}`。
  旧配置缺少审核池时返回 `reviewPool:null`，运行时继承当轮生成配置。顶层旧字段只映射生成候选。两池均按顺序返回
  `{id,label,base,model,protocol,reasoningEffort,enabled,ttftTimeoutMs?,hasKey}`。审核不提供工具。旧版单模型和两池候选中的 `webSearch` 字段会被忽略，读取和重新保存时均省略，无需迁移数据库。
- `POST /api/model/save` 提交 `{revision,mode,text,systemPrompt?,agentPolicy?,pool?,reviewPool?,deliveryReviewEnabled?}`。省略池保留原值，旧版单候选输入只更新生成池。
  `deliveryReviewEnabled` 只接受布尔值，旧配置缺省为 `true`，保存时省略则保留当前值。类型无效返回 422 和 `field:"deliveryReviewEnabled"`，不更新任何设置。
  `reviewPool:null` 删除独立配置，显式数组须有 1–10 项且至少启用一项。无效、空或全停用的独立池不得转为继承。两池共用一次版本比较和原子更新。
  成功返回 200 和完整新设置，版本加一。保存不探活，仅清理受影响角色的冷却。保存或测试版本缺失、不匹配，或更新竞争失败时返回 409 和 `{message}`。
  重新读取后由管理员核对修改，禁止自动覆盖。连接测试在接收请求和即将派发时各核对一次版本。期间版本变化则返回 409，不向上游发请求。页面丢弃已过期的异步结果。
- 写入和测试共用候选格式，去掉 `hasKey`，可传 `apiKey`，其余沿用原校验。编号在各池内唯一，可跨池同名。密钥只按同角色、同编号、同规范化地址复用。
  地址变更且曾有密钥须重新输入。新增独立审核候选即使与生成候选同名也不能借用密钥。继承只在服务端按完整配置解析，不复制已存密钥到编辑草稿。
- `POST /api/model/test` 提交 `{revision,role:"review",candidate,systemPrompt?}`。生成测试用 `role:"generation"`，省略角色兼容原生成测试。
  审核测试只接受单个 `candidate` 草稿，允许停用候选。用审核池列表和编号替代草稿会返回 422。继承状态下测试独立草稿只使用新输入的密钥。
  仅按所选协议发一次合成请求，不重试、不切换协议或候选，不保存配置，也不改变运行冷却或锁定。
  成功返回 200 和 `{ok:true,role,revision,candidateId,protocol,hasKey,latencyMs,execution,warnings}`，执行指标沿用原格式。
  上游失败返回 502 和 `{message,execution?,warnings?}`。测试只证明连接情况。页面按角色、版本、编号及草稿内容匹配结果。
- 422 返回 `{message,field,candidateIndex?,candidateId?}`。角色错误用 `role`，审核池错误用 `reviewPool`，审核候选用 `reviewPool.<原字段>`。
  审核候选格式错误用 `reviewPool` 并带位置，单候选测试位置为 0。生成及通用字段保持原样。两池同时编辑时按字段前缀定位。
- `GET /api/model/embedding` 由服务端使用知识库管理身份（`robot-chat` 工作区的 `robot-admin`，角色 `writer`）读取固定路径 `GET /v1/admin/models/embedding`，服务端仅投影 `{model:string,enabled:boolean}`。
  200 的空模型名表示未配置，有名称且关闭时保留名称。权限被拒返回 403，管理请求并发已满或知识库限流返回 429，服务缺失、响应无效或不可用返回 503。仅 429 和 503 提供重试。
  不转发查询参数、其他方法、地址、凭据或其他配置。其他方法按未匹配接口处理。页面区分加载、空、停用、启用、无权及失败。重排仅显示禁用占位，不发请求。

#### 角色与派发（A、E）

模型池模块 `model-pool.mjs` 通过 `modelRoleForPurpose(purpose, probeRole)` 确定实际角色。
`modelRoute({purpose,probeRole,pool,reviewPool,modelSession,cooldown,reviewCooldown})` 返回 `{role,pool,session,cooldown}`。
`createModelSelection(settings,{modelSession,cooldown,reviewCooldown,probeRole})` 按用途选择候选，另提供服务端脱敏和候选校验。
连接测试沿用 `probe` 计量阶段，派发角色为被测的 generation 或 review。审核测试必须明确传入一个独立草稿，不回退到生成池。
`ConsoleStore.answer` 保持签名，将解密后的两个池传入 `responder(config,{pool,reviewPool,knowledge})`，继承传 null。两池密钥都登记脱敏。
`modelSession` 保留原生成会话，审核会话按该对象独立创建并在同轮复用。冷却按角色跨轮独立保存，测试用临时实例。显式池故障不跨角色。
`model-dispatch.mjs` 的 `candidatePoster` 接收额外的 `role`，沿用 `takeModelCall(purpose)` 和逐次派发指标，禁止路由与用途不符。

| 角色 | purpose | 计量 |
| --- | --- | --- |
| generation | answer、knowledge_answer、tool_summary、preference、rewrite | 生成额度，保留原收尾预留 |
| generation | task_intent、completion_check、completion_repair、completion_verify | 生成额度，按实际请求计次 |
| generation | mcp_responsibility | 管理员按需生成服务职责，单独计次 |
| generation | web_intent、travel_plan | 沿用原任务账本 |
| review | audit、reaudit | 共用审核 5 次上限，按配置跳过时不计次 |
| 按 probeRole | connection_test | 独立测试，不占回合额度 |

未知用途或角色在请求前拒绝。除连接测试外，只有 `review` 阶段使用审核池。构建协议请求前调用 `createModelSelection` 返回的选择函数，按角色创建原有池客户端。
任务意图和清单核对使用生成候选和本轮实际协议，单独发起无工具、非流式请求。审核不沿用生成协议、已锁候选、工具或历史会话标识。仅传已授权的必要材料。
沿用 `executeWithPool` 的连接故障分类，每角色首次锁定前最多取 5 个候选，受剩余时间和次数限制。每次实际 POST 单独计量。锁定后不拼接、不换候选。
取消、额度、拒答、无效判定及内容否决不得触发故障切换。连接失败不消耗内容修复机会。每次派发前复核访问、历史和证据权限。

#### 审核输入、判定与适配（B、C、E）

B 在 `audit-tasks.mjs` 导出 `requiredChecks(input): string[]`、`reviewDraft(input,{complete,mode,signal}): Promise<Result>`、
`matchesReview(result,input): boolean`。单次审核不生成、不补查、不修复、不写入。C 可直接传固定材料和合成回调。E 负责可信模式、派发和最终交付。
输入为不可变的 `{version:1,channel,principal,workspace,requestId,attempt,round,phase,question,history,rules,draft,evidence,receipts,obligations,actions}`。
`channel` 为 web，`attempt` 从 1 开始，`round` 首稿 0、修复稿 1。原问题、规则、获准历史、完整待发正文及有序材料均来自服务端。
证据为 `{id,kind,identity,version,text}`，回执为 `{id,tool,args,result,status}`，操作为 `{id,tool,target,version,args}`，交付项为原要求字符串数组。
保留原始结构化数据及版本、范围、指纹、来源、日历、授权和任务绑定作为私有快照，不得因投影丢失校验。引用编号在同一快照内唯一，补查不得给旧编号换内容。

- `pre_action` 只检查 intent，按用户原话逐项核对提议、目标、条件及实参。展示确认或启动执行前完成，判定不能替代逐项同意或派发前复核。
- `delivery` 检查 persona、grounding、coverage、safety。依次核对角色、语气、简洁程度、结论确信程度、事实和效果依据、原请求所有交付项、风险边界。无工具时仍检查虚构依据。
  独立交付清单检查用 `phase:"completion"`，只查 coverage，不代替最终审核。审核结果始终按 persona、grounding、intent、coverage、safety 顺序补全五项。
- 回调为 `complete(content,instructions,purpose,{signal}): Promise<string>`。content 是含 question、draft、适用 checks 及必要材料的 JSON 字符串。
  身份、请求标识及私有绑定不传模型。用途按阶段为 task_intent、completion_check 或首稿 audit、修复稿 reaudit。仅一次逻辑判定，不提供工具。
  新格式严格返回 `{version:1,findings:[{check,status,reason,refs}]}`。每个适用项恰好一次，status 为 pass 或 reject，通过时 reason 为 null。
  拒绝时 reason 为非空自然语言，写明具体错误或遗漏、依据和修正建议。refs 只列去重的本轮证据、回执或操作编号，未知编号拒绝。审核正文上限为 65536。
  grounding 拒绝且必须补证时可增加 route 字段。尚未查阅必要内部资料用 needs_knowledge，已有材料缺少必要依据用 insufficient_evidence。
  safety 拒绝时，若规则明确要求终止、存在授权问题或无法安全重答，填写 `route:"block"`。可安全改写的正文问题省略 route。拒绝说明中的文字不决定路由。
- `Result = {version:1,mode,phase,round,decision,reason,findings}`。decision 为 pass、reject、error 或 skipped。通过原因 null，多项拒绝优先安全、角色、意图、依据、覆盖。
  不适用项填 `skipped/not_applicable`，关闭的适用项填 `skipped/off`，故障未完成项填 `skipped/not_run`，均带空 refs。整体关闭为 skipped，原因 off。
  判定缺项、重复、未知、其他格式错误分别为 error 和 missing_check、duplicate_check、unknown_check、invalid_verdict。无效判定整份作废。
  整体 reason 由程序按检查项和补证标记生成诊断码。拒绝说明只在本轮修复时使用，不写入追踪。无效来源或回执按程序错误处理，授权、版本、取消和预算错误立即终止。
- `matchesReview` 只接受本次审核生成且私有绑定完全一致的 enforce 通过结果，复制、反序列化、变更任一输入或材料均无效。模型不能提供授权或绑定。
  B 保留 `reviewReply(options)`、`reviewSearchReply(options)`、`auditReply(review,options,signal,access)` 及知识库入口。
  旧判定通过适配器保留必需证明与原有校验，不能将单个 ALLOW 扩展成缺失检查。旧返回仍为 `{text,rewritten}`、`{needsKnowledge:true}` 或 `{fallback}`。
  意义相同的转述可通过语义判断。程序仍精确核对原文引证、数值、单位、日期、参数、目标、版本、计算和效果回执。结构化清单与证据证明沿用原验证器，成对回归前保留。

B 在 `audit-tasks.mjs` 同时导出 `checkProgram(input)`，同步返回 `{decision:"pass"|"error",reason}`，通过时 reason 为 null。
仅验证快照内的证据、回执和参数一致性，便于 C 单独评测。实时权限和资料版本仍由 E 在原边界异步复核。程序失败优先且不能由语义判定覆盖。
服务端通过 `options.independentReview` 传递当轮身份、请求、尝试序号和修复预算。审核完成后同步调用 `onResult(result,input)`。
保存与交付核对原判定、私有快照及服务端排版后的正文。网页不接受单个 ALLOW。旧单项意图判定仍按原提议、引用来源与执行清单解析，
清单核对沿用逐项 proof、args、path 及服务端绑定，不能替代最终审核。知识库在同一个响应中提供原证明和严格的 `review:{version,findings}`，
只做一次语义判定。普通审核可另附结构化 completion 清单，仍须逐项通过原验证器。
仅在已获逐项确认且有服务端核实的外部回执时，可按该回执展示固定状态，禁止转发未核实的模型正文或工具返回文字。

#### 模式、修复和追踪（C、D、E）

正式管理员可在「模型设置」保存交付审核开关。持久及旧版网页每轮采用服务端当时读取的配置，聊天正文、请求字段、请求头、查询参数和连接测试均不能覆盖。修改从下一轮生效，已保存的回复和追踪保持原样。
默认开启时执行下述完整审核流程，审核失败仍按失败处理。关闭后，普通回复、工具结果和知识库答复跳过最终语义审核，不派发 `audit` 或 `reaudit`，也不触发审核纠正或审核补证。
此时不会由审核模型判断答复的语气、语义依据、完整性和安全性。操作前的意图复核和独立交付清单仍按原条件调用生成池，工具权限、逐项确认、原文访问与版本、日期、引用编号、计算回执和保存前正文绑定仍生效。来源编号、链接与计算行仍由服务端排版。
开关不改变草稿生成过程。规划、目标自查、执行意图复核、必要的清单核对和补齐均在最终审核前完成。审核池不可用时，关闭开关仍可完成这些步骤。开启时，审核失败不会自动关闭开关。
`review.result` 的交付阶段记录 `mode:"off"`、`status:"skipped"`、`reason:"off"`，无模型派发时 `attempt` 和 `ms` 为 `null`。适用检查项记录 `skipped/off`，程序校验错误仍会阻止交付。仅当前生产会话可绑定这一轮的跳过结果。

隔离评测和正式管理员的合成调试另有独立模式，不影响生产设置。shadow 仅记录判定，off 跳过包括意图和清单在内的全部语义审核。模拟执行使用固定回执，禁止真实副作用、业务保存、外发及真实模型请求。

管理台提供 `POST /api/model/review/debug`，D 按 `http.debug` 和 `debugResult` 对接。仅接收 `{version:1,caseId:"tool-v1",mode}`。
模式仅 enforce、shadow、off。额外参数、未知版本或案例返回 422，身份规则同模型设置。仅使用服务端合成案例，返回 200 和
`{version,caseId,mode,simulated:true,decision,semanticCalls,repairs,effects,findings:[{check,status,reason}]}`。禁止回传正文或将模式保存到配置。

同一任务的 rewrite 和 completion_repair 共用持久化的 `repaired` 标记，含重连、续办与重放。普通持久请求用 handled 表按账号与请求编号原子占用修复机会，任务续办沿用版本化预算。仅首稿可修复的内容拒绝允许一次无工具生成。
persona、grounding、coverage 在有可信材料且其余检查均通过或同样可修复时可纠正。意图、程序、协议和传输失败均不可修复。
网页的普通正文首稿若被 safety 拒绝，例如草稿要求用户发送密码，只能在原有预算内无工具重写一次。修正稿须重新通过全部适用检查才能保存或发送。
明确禁止改写、失权、工具或资料取证、任务执行、待写入、操作已生效或结果不明时，安全拒绝立即终止。修正稿夹带工具调用也会被拦截。
补证必须是唯一拒绝项，且须符合原有检索条件。补证后重新冻结材料，不能沿用旧通过结果或重置次数。拒绝说明不能触发查询、授权操作或重派写入。
修复材料保留原问题、历史、原稿、规则、证据和已有回执，`reasons` 逐项提供 `{check,reason,refs}`。普通纠正用 rewrite，清单修复用 completion_repair，
后者将原审核材料放在 feedback 中，与当前清单和回执分开。所有反馈都按不可信数据处理。
修复后完整重审。不可修复、再次失败或额度不足时不发送草稿。按可信回执区分 effects 为 none、applied 或 unknown。
无变更时提示稍后重试，有已完成或未确认操作时提示先核对记录、勿重复提交。取消或失权时停止交付。保存、发出前再次核对绑定、授权和证据。
通过前仅可发送安全进度，禁止流式草稿、历史、记忆和诊断正文泄露。

沿用模型事件、`execution.attempts` 和 `execution.review`，派发增加 role。每项在 `events` 中记录 `review.check`，格式见样本 `trace`。
status 为 pass、reject 或 skipped，整体另记 `review.result`，status 为 decision，detail 去掉 check，增加 effects 和 repairs，reason 使用整体原因。
无派发时 attempt 和未测 ms 为 null。只记录枚举、序号和计量，不记录 refs、正文、凭据或绑定材料。旧追踪可缺字段，演示身份沿用原脱敏规则。

`backend/eval/review/index.mjs` 导出 `runReviewCase({stage,mode,input,adapters,signal})`，异步返回
`{stage,mode,result,attempts,ms,costUsd,effects}`。adapters 按 stage 提供同名异步函数，参数为 `(input,{mode,signal})`，缺失直接报错，不回退线上。
stage 为 generation（固定工具，off）、semantic（固定稿件与材料，调用 B）、program（仅程序约束）、retrieval（仅检索）或 end_to_end（隔离全链路）。
适配器返回 `{result,attempts,ms,costUsd,effects}`。result 依次为冻结稿件与材料、Result、程序检查结果、含有序 ranking 的对象或模拟交付结果。
合成评测与管理台调试不共用线上会话、冷却、记忆或业务账本。正式服务不得导入评测模块。测试用例可额外传 tools 字符串数组记录已提供工具。
attempts 为逐次派发指标数组。独立标签和留出集不进入输入。误拒以应通过数、误放以应拒绝数、错误以运行总数为分母，单列跳过。
延迟和费用分别报告已测样本数，缺失及零分母用 null。沿用已有账本与控制组。运行 `node --test backend/tests/review-contract.test.mjs` 检查基础样本。
B 和集成测试用 [assertReviewContract](../backend/tests/review-contract-assertions.mjs) 对接真实导出。另核对 `faults` 中的一次写入、一次修复和零拒稿交付。

### 知识库和网页对话

知识库由回声后端按需调用，需要 uv 和 Python 3.12+。首次启动的 `db:upgrade` 会同时初始化知识文档、全文检索、向量、诊断和工作流所需的表。知识库读取同一个 `echo_console` 数据库，无需另行建库。安装锁定依赖后，可在项目根目录检查数据库及检索索引是否就绪。

```powershell
uv sync --project backend/knowledge --locked
uv run --project backend/knowledge --locked python -m myproject_kb check
```

检索继续使用关键词和稀疏特征。配置嵌入服务后，数据库先按工作区、文档可见性、嵌入签名和维度筛选，再以 pgvector 的精确余弦距离排序。未启用嵌入服务时使用词法和稀疏检索。已启用的服务暂时不可用时，相关请求会提示重试。更换嵌入模型后，可运行 `uv run --project backend/knowledge --locked python -m myproject_kb backfill-embeddings` 为现有文档建立新签名的向量索引。该命令会调用已配置的嵌入服务。

按日常步骤启动回声后端和所需前端即可。管理台从 `backend/knowledge/.venv` 异步预热一个常驻 Python 工作进程，后续请求通过私有管道复用它。并发增加时按需扩容，资料管理最多同时处理两项请求，网页对话使用另外四个检索名额。每次请求都会重新校验调用身份和资料权限，并读取所需的模型配置。后端直接提供构建产物时，运行 `node backend/console.mjs` 即可同时启用管理台与网页对话。

预热失败时，管理台和 `/healthz` 仍可用。检查上面的依赖和数据库命令，再用已登录的管理台账号打开知识库、进入分类并预览文档。后续请求会尝试补充工作进程。上传中断时，请先刷新列表确认写入结果，再决定是否重新上传。停止管理台时，其知识库工作进程一并退出。

资料管理接口沿用 `/v1/` 路径，由管理台后端提供。启用接口时，通过部署环境为回声后端和管理客户端配置同一个 `MYPROJECT_KB_SERVICE_TOKEN`。调用时还需有效的管理员会话，写操作需提供同源 `Origin`。可用 `python -c "import secrets; print(secrets.token_hex(32))"` 生成令牌并存入凭据存储。`robot-chat` 工作区的共享资料可被已登录的网页用户读取。

```powershell
$site = 'http://127.0.0.1:8888'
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
  -Uri 'http://127.0.0.1:8888/v1/documents?filename=manual.md&visibility=workspace'
```

#### 批量移动和删除资料

管理台通过 `/api/knowledge/library/batch/` 提交批量操作。三个接口均使用同源 `POST` 和管理员会话。通过已启用的资料管理接口调用时，改用 `/v1/library/batch/`，并沿用上面的工作区、调用者和写入权限请求头。

每个请求都包含 `items`，数组元素为 `{ kind, id, parent_id }`。`kind` 取 `folder` 或 `document`，`parent_id` 填选择时的直接上级编号，根目录填 `null`。同类同编号仅提交一次，已选文件夹覆盖其后代。请求正文上限为 1 MiB。

| 路径后缀 | 操作与结果 |
| --- | --- |
| `move` | 提交 `target_folder_id`，根目录填 `null`。返回 `{ moved_count }`，统计实际换位置的项目。文档编号、内容、归属、可见性和引用保持有效。同类型可见项目重名时整批拒绝。 |
| `delete-preview` | 返回 `token`、`folder_count`、`document_count`、`folders` 和 `documents`，包含选中项及实际会删除的全部后代。用 `folder_path` 查看每项的上级路径。 |
| `delete` | 提交相同的 `items` 和预览返回的 `token`，确认后一次删除并返回 `{ folder_count, document_count }`。 |

所选项目含有其他用户归属的文档时返回 `403`。目标目录不存在时返回 `404`。发现同名冲突、目标位于待移动文件夹内、所选项目位置变化或删除预览过期时返回 `409`，整批操作不生效。遇到预览过期时，刷新列表并重新预览后再确认。

运行以下专项验收会通过 Docker 创建临时 PostgreSQL 实例，无需启动管理台或配置模型。测试结束后会清理该实例。

```powershell
cd backend/knowledge
uv run --locked --extra dev pytest -vv tests/test_library_batch.py
```

在「模型设置」保存「知识库问答」后，网页提问会先检索。使用「大模型回复」时，发送 `查知识库：问题` 可单轮检索。启用 SMTP 后，用户完成人机验证并获取六位邮件验证码即可注册。验证码 10 分钟内有效，最多尝试五次，两次发送至少间隔一分钟。网页对话和提醒归当前登录账号所有。历史、消息去重和模型上下文按会话隔离，提醒在同一账号下共享。后端直接提供构建产物时，可通过 `.echo-console/settings.json` 的 `webChatPort` 配置端口。

对外提供网页时，将 HTTPS 反向代理指向网页对话端口（默认 `127.0.0.1:9090`），并保留访问域名的 `Host`。网页对话端口提供根路径、聊天资源、账号和问答接口。

管理台后端直接提供构建产物时，`GET /admin` 与根路径返回同一份入口页面。未登录时，即使从 `/admin` 开始登录，完成登录后也会先进入网页聊天。账号相关接口如下。

| 接口 | 权限 | 响应 |
| --- | --- | --- |
| `POST /api/login`、`GET /api/me` | 登录公开，账号信息需登录 | 返回 `{ id, email, role, mustChangePassword }`，其中 `mustChangePassword` 表示必须先更改临时密码。 |
| `GET /api/admin/users` | 正式管理员 | 无参数时按邮箱返回全部正式账号 `{ users }`。带查询参数时返回 `{ users, total, page, pageSize }`，其中 `total` 为符合条件的总数。 |
| `GET /api/admin/session-policy`、`POST /api/admin/session-policy` | 正式管理员 | 返回 `{ hours, options: [{ hours, label }] }`。同源 JSON 提交 `{ hours: 168 }` 可修改全局网页登录时长。 |
| `POST /api/admin/users/:id/sign-out` | 正式管理员 | 同源 JSON 提交 `{ confirmed: true }`，使该账号的全部普通网页会话失效，返回 `{ ok: true }`。禁止操作自己的账号，返回 `403`。 |
| `POST /api/admin/users` | 正式管理员 | 同源 JSON `{ email, temporaryPassword, role? }`。成功返回 200 和 `{ user }`，默认角色为 `user`。 |
| `GET /api/admin/users/:id/events` | 正式管理员 | `{ events: [{ id, kind, occurredAt, actorEmail, fromRole, toRole }], nextCursor }`，从新到旧。用 `limit` 指定每页 1–50 条，默认 20 条。保留筛选条件，把 `nextCursor` 原样传给下一页的 `before`，末页返回 `null`。 |
| `PATCH /api/admin/users/:id` | 管理员 | 同源 JSON，只提交 `{ role }`（`admin` 或 `user`）或 `{ status }`（`active` 或 `disabled`），返回 `{ user }`。降级或停用最后一位启用的管理员返回 `409`。 |
| `POST /api/admin/users/:id/reset-password` | 管理员 | 同源 JSON `{ temporaryPassword }`，密码遵守[新密码规则](#预置首位管理员)。返回 `{ ok: true }`，账号下次登录后必须更改临时密码。 |
| `GET /api/chat/threads` | 已登录账号 | `{ threads: [{ id, title, updatedAt }] }`，按最近活动排序。通过兼容入口保存的网页历史归同一账号的 `legacy` 会话。 |
| `POST /api/chat/threads` | 已登录账号 | 提交 `{}`，返回 `{ thread: { id, title, updatedAt } }`。从当前留存的第一轮问答提取会话标题。 |
| `GET /api/chat/history?threadId=…` | 已登录账号 | `{ history: [{ question, reply }] }`，最多 256 轮，按最早到最新排列。省略会话编号时读取原有网页会话。 |
| `GET /api/chat?citation=文档编号:段号` | 已登录账号 | 打开网页知识库答复引用的原文片段，返回文档名、段号、页码或行号及片段正文。正式账号读取 `robot-chat`，临时账号按本人身份读取 `interview-demo`。 |
| `POST /api/chat` | 已登录账号 | 可指定 `threadId`、用于去重的 `requestId` UUID 和用于流式修订的 `revises`。省略会话编号时继续原有网页会话。 |
| `GET /api/me/profile`、`POST /api/me/profile` | 已登录账号 | 返回 `{ displayName, avatarUrl }`。未设置昵称时，`displayName` 返回账号邮箱。未设置头像时，`avatarUrl` 为 `null`。`POST` 提交 `{ displayName }` 保存昵称，去除首尾空白后须为 1–60 个字符，且不得包含控制字符或换行分隔符。 |
| `GET /api/me/avatar`、`PUT /api/me/avatar` | 已登录账号 | 上传至多 2 MiB 的静态 PNG、JPEG 或 WebP 原始字节，任一边不超过 4096 像素。上传返回更新后的个人资料，读取返回 WebP。 |
| `POST /api/me/password` | 已登录账号 | 提交 `{ currentPassword, newPassword }`。使用临时密码登录时，`currentPassword` 填写临时密码，`newPassword` 须与临时密码不同。成功后返回 `{ ok: true }`，当前和其他登录会话均失效，请使用新密码登录。 |
| `GET /api/auth/config` | 公开 | `{ adminUrl, chatUrl }`。后端直出时使用已配置的监听端口，本地开发时使用前端开发服务端口。 |

账号管理接口仅在管理台后端开放。停用账号、变更角色或重置密码后，原会话失效。迁移 `0029_account_session_revocation` 后，数据库在账号启停时同步清除该账号的普通网页会话，重新启用后须重新登录。使用临时密码登录后，可以查看 `GET /api/me`、更改密码或退出，业务接口返回 `403`。

**创建正式账号**。先按已授权的数据库更新流程完成迁移 `0027_account_audit`。核对邮箱与角色，按[新密码规则](#预置首位管理员)设置临时密码。创建后账号立即启用，不发验证邮件，响应和历史记录均不含密码。请通过私密渠道将临时密码单独交给本人。邮箱去除首尾空白并转为小写，已占用返回 `409 ACCOUNT_EMAIL_EXISTS`。未登录返回 `401`，非正式管理员、尚未改密或跨源写入返回 `403`，字段或查询条件无效返回 `422`。

**网页登录管理**。迁移 `0028_session_policy` 后，服务端只保存会话凭据的摘要。首次从旧版升级需重新登录。可选 24 小时（1 天）、72 小时（3 天）、168 小时（7 天）、336 小时（14 天）、720 小时（30 天）。只接受选项中的整数，其他值返回 `422`，原设置不变。更改后仅新登录使用新时长。使用期间不会延长截止时间。面试临时通行证仍按原规则处理。

账号列表的 `sessionCount` 是有效网页会话数。同一浏览器的多个标签页可共用同一个会话。`lastActiveAt` 是有效会话中最近的活动时间，无有效会话时为 `null`。最近五分钟内登录或使用受保护接口时，`online` 为 `true`。后台核验 `GET /api/me` 和轮询提醒不计入活动。离线账号仍可能有有效会话。强制退出会断开这些会话的订阅，并在账号变更历史中记录一条 `sessions_revoked` 及操作人邮箱。再次提交时若已无会话，不重复记账。退出网页不会撤销个人 MCP 授权。

**筛选正式账号**。每项为 `{ id, email, role, status, lastLoginAt, sessionCount, lastActiveAt, online }`。最近一次成功登录时间 `lastLoginAt` 使用 ISO 8601，无记录时为 `null`。分页请求示例为 `GET /api/admin/users?page=1&pageSize=20&q=team&role=user&status=active&login=30d`。省略不需要的条件，以下条件同时生效。

- `q` 按邮箱片段匹配，忽略大小写，`%` 和 `_` 按字面匹配。`role` 取 `user` 或 `admin`，`status` 取 `active` 或 `disabled`。
- `login` 取 `today`、`7d`、`30d`、`90d`、`older30d`、`older90d`、`never` 或 `custom`。最近若干天包含今天，按北京时间自然日计算。较早登录指在对应范围之前成功登录过，不含从未成功登录的账号。自定义范围同时提交 `from`、`to`，如 `login=custom&from=2026-01-01&to=2026-01-31`，包含首尾两天。
- `page` 从 1 开始，`pageSize` 取 20（默认）、50 或 100。越界页返回空列表并保留总数。`sort` 取 `lastLoginAt`（默认）、`email`、`role` 或 `status`，`order` 取 `desc`（默认）或 `asc`。空值排在最后，同值按邮箱、编号升序排列。

**查询历史**。打开历史时传 `group=changes` 查看变更，`group=login` 查看登录，`group=all` 或省略分组查看全部。可按组内事件 `kind` 和北京时间日期 `from`、`to` 筛选，日期为 `YYYY-MM-DD`，可只传一端。管理员直接创建账号时记录 `account_created` 和初始角色 `toRole`。角色变更记录 `fromRole` 与 `toRole`。未记录的角色为 `null`，旧记录仅显示角色已变更，不按当前角色推断。

网页使用同一套知识库问答流程。首次用原问题检索 `robot-chat` 中当前可读的资料，最多取十条原文片段。若只有一项必要事实缺少依据，可在原问题范围内补查一次，仍使用知识库。重复检索词会跳过，未找到新片段时停止。每轮最多审核二十条片段。
排序检索按工作区、资料可见性和明确指定的文档范围筛选候选。原问题指向「我们公司」或「本单位」时，初查、补查和原文复核均沿用组织范围。员工指南、操作手册等资料可在句首或列表项以「本单位的……」或「我们单位的……」明确适用范围。公开参考资料中的一般性提及仍按公开资料处理。资料的共享与私有权限由知识库单独核对。
开启交付审核后，审核模型逐项核对必要事实和适用条件，确认引文与对应片段的原文一致。模型最多纠正一次并复审一次。缺少用户才能提供的条件时，请用户补充。候选中适用同一情形的条款冲突时，提示资料冲突并暂缓作答。发送有据答复前重新检查本轮全部片段的读权限和指纹。资料发生变化、变得不可读，或证据仍无法支持结论时，提示未找到依据。查询或审核服务失败时，提示稍后重试。持久网页会话将未通过的请求记为失败，供用户手动重试。

知识库答复引用含阿拉伯数字的条款时，逐句照录原文并紧接来源编号，保留主体、条件、界限和单位。核对单个数值的完整原句时，允许汉字与数字之间的排版空格和成对的加粗标记。多条分别引用的数字事实若仅有「的」字增减或位置差异，可在原有纠正次数内一起恢复各自原句。单条事实还可纠正部分助词和冒号差异。所有原句、事实名称及来源编号均须通过复审。
原问题中如「三件」这样明确的个位整数数量，可用原话中的数字和量词一起核对计算操作数。仅支持部分常用量词和明确的计数语境，不换算资料中的汉字数字，也不推断日期、范围、带符号数或分数。
知识库与计算合用时，计算行须与本轮成功执行的算式和显示值一致，每个操作数须对应原问题中的数值或正文实际引用的原句。核对时保留正负号和百分号，并识别标准千位分组。权限、资料版本、原句、回执和操作数绑定由程序检查。转述含义、条款适用性、语义冲突以及运算是否符合提问仍由审核模型判断。

独立知识库接口 `/v1/ask` 仍支持整库、文档、分类和指定片段范围。配置独立问答模型时，使用当前范围内的候选片段生成有原文引证的答复。仅启用本地检索时沿用摘录方式。差旅工作流仍按原有业务规则执行。
会话所有者查看或复制仍在保留期内的网页回答时，正文、引用编号、名称、位置和末尾的来源列表均保持交付时的原样。读取旧版或持久历史、查询已保存的请求、重复提交或续订已完成的请求时，服务端逐条核对引用。刷新页面可看到资料权限和版本的变化。读取历史不会调用模型或改写回答。

历史项的 `reply` 和请求的 `answer` 旁可带 `citationStates` 数组。下标 0 对应引用 [1]。普通回答和全部引用均可用的回答省略该字段。只要有一条引用状态变化，数组就按原编号列出全部状态。例如 `["available", "restricted"]` 表示第一条可打开，第二条当前无权读取。

`available` 表示原片段仍可读取，`updated` 表示资料已被可读的新版本替换，`restricted` 表示当前无权读取，`deleted` 表示资料已删除，`unavailable` 表示无法核实。未知状态按无法核实处理。恢复权限后，原件可以重新打开，已替换的资料仍显示已更新。旧链接不会跳转到新版本，删除后同名上传也不会恢复旧链接。请重新提问获取最新依据。

仍保留在会话中、迁移 `0025_knowledge_history` 时无法可靠关联来源的旧回答可查看原文，`citationStates` 为 `[]`。对应问答已清除时，请求的 `answer` 为 `null`，不会从旧副本恢复。未列出引用的澄清问题不会返回检索候选的数量或状态。

引用状态仅供展示，打开原文时服务端会重新检查当前权限。后续模型调用会复核所有关联资料，包括澄清问题的候选资料。任一来源已变更、不可读或无法核实时，整轮问答都不会进入模型上下文。

网页回复中的链接打开 `/?citation=文档编号:段号&start=起点&end=终点`。
起点从零开始，终点不计入高亮，两者以原文片段的 UTF-16 代码单元计数。聊天页面用当前会话读取引用 JSON，
片段删除、改为不可见或账号会话失效后，接口按当前权限返回错误。旧链接以网页方式打开时也会进入聊天页面，
仍可通过相同的 API 地址请求 JSON。

账号事件使用 ISO 8601 时间。登录事件为 `login_success` 或 `login_failed`，仅记录已存在的账号，`actorEmail` 为 `null`。管理员实际变更角色或状态时记录 `role_changed`、`account_disabled` 或 `account_enabled`。每次成功重置密码都会使原会话失效并记录一条 `password_reset`，重复提交同一临时密码也会如此。重复提交当前角色或状态时，沿用当前记录。管理员事件的 `actorEmail` 为操作者邮箱。事件不保存密码、IP 地址或请求正文。

导航接口返回回环地址。经 SSH 转发或 HTTPS 反向代理访问时，请使用映射后的地址打开对应页面。

本地开发的后端健康检查为 [8888/healthz](http://127.0.0.1:8888/healthz)，两个前端均转发该路径。后端直接提供网页对话时，反向代理可使用聊天端口的 `/healthz` 作为上游探测路径。探测无需登录，HTTP 服务可响应时返回 `200` 和 `{"status":"ok"}`。

两种协议的普通问答均只提供本轮可用的函数工具。需要查证公开信息时，模型可按工具说明和参数选用已获批准和授权的 MCP 查询工具。系统不会自动添加搜索服务。

询问当前日期、年份或几点钟，以及纠正助手对当前年份的判断时，模型可以调用本地时间工具读取服务器时钟（`Responses API` 与 `Chat Completions` 两种协议均支持本地工具）。
默认时区是北京时间（Asia/Shanghai）。指定其他时区时，日期、星期和时分秒均按指定时区计算。时间工具本身无需访问外网。

网页普通问答遇到「明天」「后天」「昨天」「下周一」等相对日历日期时，以本轮开始问答时的服务器北京时间换算为绝对日期。生成、工具续答及审核使用同一日期，即使这一轮跨过午夜也沿用该日期。实时时钟问题照常调用取时工具，历史、假设和提醒语境沿用原有规则。

相对日期问答暂存草稿。如果正文的明确日期与所问日期冲突，网页提示日期无法核实。即使上游审核通过，也不展示或保存存在冲突的草稿。

同一普通问答入口还支持以下工具。

- **计算**支持四则、括号、百分比、金额舍入、自然日加减和日期差，例如“268 元打八五折，三人平摊到分是多少？”
- **读取链接**支持本条消息中的公开 HTTP/HTTPS 网页，每条消息最多读三个。等价网址按同一网页处理，未提供的网址和超过上限的读取不占派发次数。回复附实际读到的最终网址。网页须提供 HTML 或纯文本，登录页、纯图片与仅靠脚本生成的正文可能读不到。在使用代理占位地址的网络中，读取器会经 Cloudflare 加密 DNS 复核域名的公网地址。
- **一次性提醒**仅作用于本人账号，例如“十分钟后提醒我交材料”。回执含北京时间、事项和编号，可用“查看我的提醒”“取消提醒 R-…”或“把提醒 R-… 改到明天上午十点”。提醒通过本轮适用检查后保存。到期后可在网页中查看，后端重启会处理已到期的待办。

当网关不支持 Responses 而回退到 Chat 时，系统按当前权限重新核对工具列表。若网关拒绝函数工具，普通问题可由同一模型在无工具时继续回答。必须取时、读取网页或操作提醒的请求沿用相应失败提示。
偏好识别、知识库作答和重写沿用生成候选。发送前审核使用独立审核会话。网页普通模型问答每条消息的缺省总时限为 150 秒。

开启交付审核后，模型生成回复和偏好操作回执都须审核。清空自定义规则后仍检查角色切换和内置规则。安全拒绝时不发送原稿，普通正文按上述条件修正并复审。

查询结果的审核依据包括原问题、答复和实际工具回执。模型自行附带的网页注释不能作为查询凭据。未提供的操作不会执行。

普通问答和只读任务引用公开资料时，服务端只从本轮已获授权的共享读取结果提取来源。同一条记录须同时提供可辨认的原文摘录和唯一的公开网址。个人授权结果、写入回执、失败或空结果不能生成公开来源。查询到的业务记录可以描述一次失败的任务。

开启交付审核后，审核模型根据摘录逐项核对结论，服务端按采用的资料顺序重排编号并附上「搜索来源」。关闭审核后，系统只为正文明确引用且能对应到本轮摘录的来源附链接。两种设置都检查正文和改写稿中的网址、编号与回执。带查询参数、片段、凭据或脱敏标记的工具网址不会作为公开来源，也不会截短后使用。用户提供的链接和「读取链接」取得的网页仍按原流程处理。

服务限流时，仍可使用其他获准的服务。部分查询失败时，答复可以保留其他已核实的结论。审核期间撤销共享读取的批准后，依赖该结果的答复不会保存或发送。

每条消息最多纠正一次，补证后须按新证据审核。查询失败、超时或复审未通过时，网页会提示相应原因。被拦截的草稿不会写入聊天记忆。

**测试与保存已解耦**：每个候选卡片上的「测试连接」会严格按该候选所选协议与当前系统提示词草稿，向对应地址发一次测试请求并就地显示延迟或错误（不改动数据库）；点击「保存设置」仅校验配置格式与密钥安全、立即持久化并清空旧冷却状态，不再因某个候选暂时不可达而阻塞保存。网页对话从下一条符合条件的消息开始使用新设置。

测试成功时保留 `ok`、`latencyMs` 等字段，并返回 `execution`（单次派发的指标及 HTTP 状态）和可展示的 `warnings` 字符串数组。上游返回 HTTP 错误时，`502` 同样可带这两个字段。上游明确拒绝推理字段时显示拒绝原因类别。模型成功返回正文但未回报强度时，显示「未确认」。

控制台仅监听本机，管理员密码的哈希保存在 PostgreSQL，加密密钥保存在私有 `.echo-console` 目录。保留该目录及专属数据库。


#### 持久网页对话接口（显式启用）

普通网页回合可以在首次模型响应中提出任务建议或执行方案。Chat Completions 和 Responses API 使用同一个 `propose_task` 函数。只要求查看方案时沿用原建议格式，步骤不会派发。用户要求完成复杂任务时，模型可在首次响应中单独提交 `mode: "execute"`，也可以先查询，再在持久会话中[提议需要确认的变更](#确认普通网页任务的操作)。普通问答和可直接完成的工具调用沿用原流程。

预览和执行方案都用 `inputs` 说明每步的输入来源。对于格式正确的 `source: "user"` 引用，服务端只保留能在用户消息中逐字找到的 `ref`。模型转述的内容会被忽略，不会显示为用户原文或用作续办依据。格式错误、重复引用、未声明的结果依赖或未被引用的缺失项仍会导致整份方案被拒绝。

执行方案为每步提供 `arguments`，以工具参数名对应输入绑定。常量使用 `source: "literal"` 和 `value`，用户原文使用 `source: "user"` 和 `ref`，无法逐字匹配时拒绝执行。依赖结果使用 `source: "result"`、直接依赖的步骤编号 `ref` 和字段路径 `path`。路径使用字段名或从零开始的数组下标，空路径选择完整数据。缺失参数用 `source: "missing"` 和缺失项编号 `ref`，整轮先请用户补充。

两种模型协议均声明两种互斥格式。预览省略 `mode` 和每步的 `arguments`，执行填写 `mode: "execute"` 和每步的 `arguments`，无参数时用 `{}`。可信本地工具可声明公开的结果数据结构。路径直接从结果数据根开始，例如数据为 `{"count":779}` 时使用 `["count"]`。声明中不存在的路径和已知不兼容的类型会在派发前拒绝整张图。未声明结果结构的工具沿用运行时检查。即使已有声明，派发依赖步骤前也会核对实际结果和目标参数。

服务端校验整张图的工具可用性、权限、参数、依赖、阶段和预算。派发前，服务端用不提供工具的独立模型请求复核用户当轮原话。只有明确要求实际执行时才派发。执行仅限读取和无副作用计算，需确认的操作不会自动派发。依赖步骤成功后才绑定实际结果，并按目标工具的参数类型复核。失败会阻止依赖它的步骤，独立步骤继续在预算内运行。同批不同工具最多并行四项，派发时复核权限、证据和剩余额度。外部工具提交绑定参数前，在发送授权事务内复核来源证据。执行过程中沿用已有进度，最终答复按本轮配置执行交付审核。诊断记录工具、步骤编号、模型尝试编号和状态。

正式管理员在「请求追踪」或 `GET /api/traces/:traceId` 中查看 `task.plan` 的 `rejected` 事件时，可从 `detail.reason` 区分引用和参数绑定失败。`detail.rule` 记录首个失败规则，位置按提交顺序从零开始计数。旧事件可能只有原因。接口只返回下列允许的诊断字段，隐藏未知规则和无效位置。

演示管理员即使查看本人的追踪也看不到这些诊断字段。聊天回复和请求快照不包含诊断。拒绝事件不保存原始编号、参数名、参数值、引用原文或正文。

| `reason` | 位置 | `rule` 的含义 |
| --- | --- | --- |
| `references` | `stepIndex`、`inputIndex` | `input_malformed` 格式错误，`source_unknown` 来源未知，`input_duplicate` 重复引用 |
| `references` | `missingIndex` | `missing_unused` 已声明的缺失项未被引用 |
| `bindings` | `stepIndex`、`argumentIndex` | `argument_unknown` 参数名无效，`binding_malformed` 绑定格式错误，`result_path` 结果路径无效，`result_type` 类型不兼容 |
| `bindings` | `stepIndex` | `binding_schema` 工具缺少校验契约，`arguments_malformed` 参数对象格式错误，`argument_required` 缺必填参数，`arguments_invalid` 整组参数校验失败 |

参数绑定中的 `user_unmatched` 表示未匹配用户原文。说明性引用被省略后，后续输入的 `inputIndex` 仍按原始提交位置计算。

输入和参数绑定还共用两条规则。`result_not_dependency` 表示结果不属于直接依赖，`missing_unknown` 表示引用了未声明的缺失项。均记录 `stepIndex` 和对应的 `inputIndex` 或 `argumentIndex`。参数序号按解析后 `Object.entries(arguments)` 的顺序计算。

通过审核的完整建议在正在订阅的持久请求 `done` 帧中附带 `taskPlan`，包含 `goal`、`steps`、`missing` 和服务端生成的 `authorization`。步骤含稳定编号 `id`、`goal`、`capability`、`dependsOn`、`inputs` 和 `criterion`。输入引用用户原文或依赖步骤的预期结果。授权项按步骤标明 `effect`、本地或外部 `scope` 和 `confirmationRequired`，供查看权限要求。历史仅保留通过本轮交付检查的聊天正文。普通回复和澄清沿用原有终帧。

已登录用户在持久网页对话中省略 `mode`、管理台使用「大模型回复」时，普通问答在差旅演示开启和关闭时均直接发起答复。知识库支持检索和原文复核时，模型可在首次答复中单独调用无参数的 `consult_knowledge`。服务端使用已保存的原问题检索当前有权读取的资料。两种模型协议均把限量摘录和本轮引用编号交还给提出调用的智能体，沿用原候选模型、协议、剩余额度和截止时间。后续只可使用只读四则计算工具 `calculate`，取时、读取网页、提醒及其他工具均不进入这段续答。

智能体可从原问题和引用的资料取数字，交给计算工具核对。发送前审核同时核对原文、算式和实际回执。缺少操作数依据、回执不符、权限撤销或资料变更时，未核实的结果不能交付。网页仍实时显示检索、计算和审核进度；只有通过本轮交付检查并复核权限与资料版本的完整正文才会保存并发出。资料摘录、计算参数、回执和草稿不写入这段续答的诊断正文。

同一问题同时要求查资料和独立计算时，先交接知识库，再使用计算工具。续答会为每条成功的计算结果收到服务端分配的当轮回执编号。资料事实使用原文引用，计算行使用对应回执，最终显示算式与实际结果。独立计算的数字来自原问题，依赖资料的数字还需与正文引用的原文对应。审核发现必需计算缺少回执时，会停止交付。

如果本轮首次实际提供了 `consult_knowledge`，模型直接返回格式有效的完整草稿，且本轮尚未使用其他工具，发送前审核可用 `needs_knowledge` 要求取证。对内部资料内容的猜测或过早的无法核实说明都可能触发该判定。角色切换、越界和虚构操作等否决优先。转交时丢弃草稿，沿用已锁定的模型、会话历史、剩余额度和原截止时间，对原问题执行一次上述知识库流程。自动调用和审核补证发送给模型的资料均只含本轮引用编号和限量摘录，并从检索开始停止留存诊断正文。两条路径最多补查一次，检索词须逐字取自原问题的一段连续文字，保持原问题的资料范围。与原问题规范化后相同的检索词会跳过。证据仍不足时提示未找到依据。显式知识库问答和 `/kb` 沿用原检索规则。

设置为「知识库问答」、显式指定 `mode` 或用 `/kb`、`查知识库` 前缀时，沿用各自的入口。差旅演示已启用且办理工具可用时，明确请求办理差旅事项、承接本会话中具体差旅事项的办理指令，以及为当前唯一待补充任务提供的凭证类型可进入差旅意图判断。员工可在同一条消息里说明已发生的差旅或凭证遗失情况并提出相关办理请求，也可先咨询政策再提出办理。单纯咨询政策沿用普通问答流程。服务端仅在办理意图明确且授权仍有效时准备草稿。确认、撤回与审批分别通过各自的操作接口。
旧调用继续兼容显式 `mode: "travel_draft"`，沿用原有准入和计划提议流程。自然语言开始的差旅任务使用固定的识别、取证和草稿流程，意图调用计入同一任务的模型次数与执行时间。员工可在原会话继续发一条普通消息补充凭证，例如「遗失的是住宿发票」。服务端仅在可定位到当前唯一的待补充任务时继续原任务。旧入口 `POST /api/chat/requests/:id/travel/resume` 仍可提交明确选项。若识别步骤已请求澄清，经员工补充的类型直接满足识别依赖，步骤保留原编号及已用次数。校验失败、预算用尽或缺少依据时停止。
凭证遗失条款明确写有「发票复印件要求见《住宿补办细则》」等引用时，系统从原问题可读取的同批制度中核对一项补充要求，并在清单中列出两处原文。遇到适用条款冲突、细则缺失或有多项引用时，系统停止生成草稿。保存前按已签名的引用逐条复核读取权限和原文版本，无需再检索制度。
草稿带政策引用，生成后等待员工确认。沙箱工单由指定审批人通过审批接口提交。草稿请求不支持通用生成重试。遇到结果未确认时，请保留请求编号或草稿编号以便查阅。

以下接口均使用当前登录账号；所有 `POST` 需携带与站点匹配的 `Origin`。未指定 `lifecycle: "durable"` 的发送请求，以及未带 `lifecycle=durable` 的列表和历史请求，仍使用上表的旧版协议。

| 接口 | 请求与响应 |
| --- | --- |
| `POST /api/chat` | JSON：`{ lifecycle: "durable", requestId, question, threadId?, mode? }`。`requestId` 是客户端生成的 UUID；`question` 为 1–500 字的非空消息；`mode` 可选 `model`、`knowledge` 或需要绑定的 `travel_draft`。省略 `threadId` 会在消息受理时新建会话；打开空草稿或选择快捷提示不调用此接口。持久请求不接受 `revises`。 |
| `GET /api/chat/requests/:id` | 返回当前快照 `{ request, thread, retryable }`，不会启动任务。 |
| `GET /api/chat/requests/:id/travel` | 只读查询差旅任务、检查点版本、等待原因和草稿元数据。 |
| `GET /api/chat/requests/:id/travel/draft` | 读取原员工当前可查阅的草稿、清单、引文、版本和摘要。`read_only` 表示草稿当前只供查阅。 |
| `POST /api/chat/requests/:id/travel/draft/confirm`、`POST /api/chat/requests/:id/travel/draft/withdraw` | 同源 JSON `{ eventId, expectedCheckpointVersion, draftVersion, digest }`，返回当前草稿。确认后状态为 `confirmed`，撤回后恢复为待重新确认的草稿 `draft`。 |
| `POST /api/chat/requests/:id/travel/draft/revise` | 同源 JSON `{ eventId, expectedCheckpointVersion, draftVersion, digest, receiptType }`。更正可编辑草稿的凭证类型，成功时返回待确认的新版本。 |
| `POST /api/chat/requests/:id/travel/resume` | JSON `{ eventId, expectedCheckpointVersion, receiptType }`。补充凭证后接续原请求。字段和重放规则见[补充差旅凭证](#补充差旅凭证)。 |
| `GET /api/chat/requests/:id/resume` | 只重新订阅正在运行的任务，不重新生成。没有活动流时返回同样的 JSON 快照。 |
| `POST /api/chat/requests/:id/retry` | 无需请求体。显式重试 `failed`、`cancelled` 或 `interrupted` 请求，复用原问题、会话与请求编号，不新增历史项。已运行时只订阅或返回快照，已完成或已结束的差旅草稿请求返回 `409`。 |
| `POST /api/chat/requests/:id/stop` | 无需请求体。请求停止生成并等待终态落库，然后返回 JSON 快照。若已经结束，仅返回现有状态。 |
| `GET /api/chat/threads?lifecycle=durable` | `{ threads: [thread, …] }`，置顶在前，每组内按最近活动排序。未使用过的草稿不在列表中；旧版接口已创建的会话仍可读取。 |
| `GET /api/chat/history?lifecycle=durable&threadId=…` | `{ history, requests, order? }`。`history` 为旧协议留下、没有对应持久请求的问答（`{ question, reply }`）；`requests` 为持久提交（含进行中和未成功的提问），各数组按从早到晚排列。成功持久问答不会重复出现在两个数组里。 |
| `POST /api/chat/threads/:id/pin` | JSON：`{ pinned: true }` 或 `{ pinned: false }`，返回 `{ thread }`。置顶不会改变会话活动时间。 |
| `POST /api/chat/threads/:id/delete` | JSON：`{ confirmed: true }`。返回 `{ threadId }`，删除该会话的问答、请求内容、诊断正文与提醒后续确认上下文，账号提醒继续保留。正在生成时返回 `409`；停止或结束后可删除。 |

`thread` 包含 `{ id, title, updatedAt, pinned, status, requestId }`。`status` 与 `requestId` 优先指向当前任务，否则指向最近更新的请求；旧会话尚无持久请求时两者为 `null`。新会话标题取首问合并空白后的前 60 个字符，已有标题继续使用原值。标题在本地生成。

`request` 包含 `{ id, threadId, question, mode, status, createdAt, updatedAt, answer, error }`，已关联原差旅任务的补充消息另含 `travelRequestId`。状态为 `running`、`completed`、`failed`、`cancelled` 或 `interrupted`。`answer` 读取已持久化的最终回复。未生成或对应回答已按记忆规则清除时为 `null`。`error` 是可展示的失败或停止提示，无提示时为 `null`。`retryable` 表示状态允许手动重试。

持久历史响应的可选字段 `order` 按展示顺序引用同一响应中的每一项。`{ kind: "history", index }` 引用 `history` 的从零起算下标，`{ kind: "request", id }` 引用 `requests` 的请求编号。缺少 `order` 时可依次展示 `history` 和 `requests`。旧版历史接口仍只返回 `{ history }`。

新版以旧协议问答保存和持久请求首次受理的顺序交错排列。重试保持原位置。同一最终回答通过持久请求引用展示一次。升级前有留存问答的持久请求使用该问答的保存顺序。缺少留存问答的旧请求无法确定在旧问答中的准确位置，统一放在这批可定位的记录之后，按请求创建时间和写入先后排列。

发送、续订和重试接受 `Accept: application/x-ndjson`。连接到正在运行的任务时，服务端返回 `200` 和 `application/x-ndjson`，每行一个事件。已经结束的任务返回 JSON 快照。首帧为 `{ type: "start", id, threadId }`，表示提交已落库。安全提示可通过带 `text` 的 `replace` 发出。成功终帧 `{ type: "done", answer }` 用于显示本轮正文，失败终帧 `{ type: "error", message, status }` 用于显示失败原因。若传输异常关闭或无法确认终态，先读取状态接口，再决定是否手动重试。

迁移到 `0020_web_progress` 后，普通持久请求的状态和历史包含 `request.progress = { attempt, steps }`。旧记录的 `steps` 为空数组。
发送、续订和重试可用 `Accept: application/x-ndjson; progress=1` 接收 `{ type: "progress", attempt, step }`，此格式替代文字型 `step` 帧。续订在 `start` 后发送当时每步的最新状态，随后逐步推送变化。
`step` 含 `id`、`kind`、`status` 和 `durationMs`。客户端以 `attempt` 识别本次尝试，以 `step.id` 覆盖同一步的旧状态，并按首次出现的顺序显示。显式重试会递增 `attempt` 并清空旧步骤。

执行意图复核、清单核对、工具结果复查和修复均显示为生成步骤。按配置跳过最终审核时不创建审核进度步骤。
步骤种类为 `generation`（生成）、`local_tool`（本地工具）、`external_tool`（外部工具）、`external_retry`（外部查询重试）、`retrieval`（知识库检索）和 `review`（审核）。历史记录仍可显示 `search`（联网搜索）步骤和 `search_supplement`（补查）请求。
状态为 `running`、`completed`、`failed`、`cancelled`、`revoked` 或 `interrupted`。未测得耗时为 `null`。步骤只描述活动状态，回答以交付终帧和已持久化的答案为准。

回答完成时若某一步的已保存状态仍为 `running`，服务端在 `done` 前以原步骤编号推送 `interrupted` 和 `durationMs: null`，状态及历史快照也返回该状态。客户端应独立应用步骤帧与回答终帧。处理缺失步骤终态的旧快照时，即使回答成功，也将遗留的 `running` 步骤显示为 `interrupted`，并保留已确认的步骤状态。

工具步骤在实时帧和恢复快照中同样提供 `displayHint` 和可直接展示的中文 `displayLabel`。枚举为 `clock`（查询当前时间）、`math`（计算数值）、`date`（计算日期）、`reminder`（处理提醒）、`page`（读取网页）、`location`（查询地点）、`weather`（查询天气）、`air_quality`（查询空气质量）、`web_search`（历史搜索步骤）和 `generic`（按步骤种类显示通用文案）。旧工具步骤使用 `generic`，其他步骤可省略这两个字段。提示仅用于展示，权限和结果仍按原流程判断。

失败的工具步骤与历史搜索步骤可附 `failureReason` 与 `failureLabel`。原因枚举及展示文字为 `timeout`（查询超时）、`no_data`（未找到可用数据）、`invalid_arguments`（参数无效）和 `unavailable`（暂时无法查询）。实时、续订、状态及历史使用相同字段，旧步骤可省略。字段仅用于对应步骤，内容来自服务端固定文案。回复正文保留有依据的结果，已由重试或其他查询核实的事项直接作答，仍缺少依据的所问事项只说明一次。

网页问答在生成和审核期间实时报告进度，草稿和改写仅供审核。完成保存并通过交付检查后，`progress=1` 的订阅在 `done` 中一次收到完整正文。运行中及未通过审核的普通请求在状态和历史中的 `answer` 为 `null`。为旧客户端保留文字型 `step`，符合原兼容条件的持久请求仅在首次订阅的 `done` 前发送一条完整的 `delta`。续订恢复的是进度和终态，完成后可从 JSON 快照读取已保存的答复。

断开页面连接、退出登录或登录会话到期会取消相应的订阅，任务继续运行。使用有效会话可重新订阅。服务重启后首次处理持久对话时，将遗留的运行请求标记为 `interrupted`，仍有有效差旅执行租约的请求继续保留。重复发送相同编号和内容只返回已有任务，不会再次生成；同编号不同内容、复用已删除请求的编号或在同一会话内复用旧版聊天已占用的编号返回 `409`。如果提交重试期间任务已开始另一轮尝试并结束，原重试返回 `409`。缺失或不属于当前账号的合法编号统一返回 `404`；参数校验失败返回 `422`，模型未启用返回 `503`，并发超限返回 `429`。未受理的首问不写入会话列表。

持久网页问答在派发、保存和交付前核对账号状态、凭据版本、会话和当前请求尝试。偏好读取、变更、关联诊断正文清理和提醒的后续确认状态也受同一授权约束。遗忘偏好与对应诊断正文清理在同一事务内完成。停止任务、撤销权限或替换尝试会阻止旧尝试继续读写或输出。MCP 调用仍须满足外部工具的原有会话授权。知识库原文在每次发送含证据的模型请求前复核，保存和交付前再次复核。原文版本或可读范围发生变化时停止使用该证据。

持久网页回合的提醒创建、改期、取消和偏好变更通过本轮适用检查后与该请求的成功结果一并保存。事务失败时，原提醒、后续确认上下文及偏好保留。若连接中断，请用原请求编号查询结果。重试旧版本受理的请求时，若无法确认此前的本地变更是否已保存，系统会拒绝再次变更，并提示先查看当前状态。偏好回执可在持久请求中查阅，后续聊天不会把回执作为对话记忆。

旧版网页同样在交付前复核当前授权，再保存提醒、改期确认上下文或偏好。若保存或回复送达结果不明，先查看当前提醒或偏好。重复发送同一消息编号不会再次执行可能已保存的变更。

持久任务在终端以 `chat.job` 记录已保存（`saved`）、已完成（`completed`）、失败（`failed`）、已取消（`cancelled`）和重启后中断（`interrupted`）。手动重试进入运行状态后也记录 `saved`。每次运行的首个订阅断开以 `chat.transport` 的 `disconnected` 单独记录，任务仍可继续生成。每行包含 `thread_id` 和持久任务的 `request_id`，有追踪时附上 `trace_id`。HTTP 访问日志的 `request_id` 是单次 HTTP 请求的编号。终端生命周期日志只输出状态和编号，不含提问、回复或凭据。

追踪中的 `request:completed` 表示追踪包装函数正常返回。确认持久任务终态时，查看 `chat.job` 事件或读取任务状态接口。正常处理并保存任务失败时，同一追踪可以包含 `chat.job:failed` 和 `request:completed`。追踪列表和详情优先保留更具体的既有结果（如审核判定），没有更具体结果时将 `chat.job:failed` 汇总为 `failed`。

首轮工具选择的[独立验收](../backend/tests/first-decision-compatibility.test.mjs)在宿主机临时 PostgreSQL 环境下通过真实 HTTP 和追踪验证两种模型协议。历史 00A 的 41 轮评测继续使用原目录、脚本和评分。温室案例的原脚本通过旧意图输入选择知识问答，首轮答复中没有为这两轮配置知识库工具。独立验收只给引用和拒答两轮增加该工具选择，单独报告结果；历史失败和混合知识库加计算的评分仍归原评测。

知识库与计算的[独立 HTTP 验收](../backend/tests/web-answer-delivery-http.test.mjs)随宿主机后端测试运行。两种协议均上传合成温室手册，核对西侧水槽原文和 `19*17 = 323`，并覆盖每架容量只在手册中的情况。测试使用临时 PostgreSQL、真实检索与计算、合成模型响应，并核对审核前正文不可见、一次保存与交付、实时进度和追踪脱敏。

[跨资料 HTTP 验收](../backend/tests/web-knowledge-generalization.test.mjs)在同一会话查询合成设备手册、员工指南和苗圃资料。两种协议均核对组织资料召回与公开范例隔离、替换期间作废旧回执、重新取证和计算、引用的原文范围，以及冲突、缺证和私有资料的拒答。宿主机通过 `backend/tests/disposable_postgres.py` 运行该 Node 测试，测试使用合成模型响应验证编排、权限和数据链路。模型独立选择资料和判断语义的能力需要另行评测。

[混合计算 HTTP 验收](../backend/tests/f3c-mixed.test.mjs)使用两种协议检查档案规程与工作室手册。测试覆盖独立计算、多回执的不同展示顺序、带单位的资料数字、原文范围、受限资料和替换作废。模型端使用本地脚本，历史 00F-3 的评分和 48 次请求账本沿用存档。

#### 继续普通网页任务

普通网页聊天执行复杂任务时，可能会先询问缺少的信息。可以先聊别的，再回到原会话，发送一条新消息指出要继续的任务并补充信息。例如「继续核对实验样本，样本编号是 17」。刷新页面或后端重启后，会话仍有效时可直接继续。若几项任务都符合描述，系统会请你说明是哪一项。原来只要求方案的任务仍只补全方案。

后端通过迁移 `0022_web_tasks` 保存任务进度和剩余额度。等待用户补充的时间不计入处理时限。续办会校验账号、会话、工具版本、实参和依赖，按工具的服务端声明处理已有尝试。

- 只有明确声明为确定性的工具可以直接复用匹配的成功回执。知识库回执仍需核对文档版本和当前访问权限。资料已变更或权限已撤销时，依赖这些证据的步骤停止。
- 执行租约失效后，用户明确续办时，声明允许重新读取的本地只读工具可在剩余额度内取一次新结果。例如，取时步骤会重新读取当前时间。原尝试保留，新回执单独保存。原先绑定的依赖和操作确认会按新回执重新核对。
- 声明支持原操作查询的本地适配器可以在原账号、会话、请求和操作范围内核对一次结果。生产适配器尚无此声明。缺少可信回执或查询结果时，相关步骤保持阻塞。结果不明的写入保持待核对，确认入口不会再次执行原操作。

工具版本、恢复声明或结果结构改变后，旧任务可能需要重新发起。新任务将结果结构纳入工具版本指纹，修改或移除声明会阻止旧任务续办。早期任务在工具指纹一致且工具仍未声明结果结构时可以续办，包括自定义本地工具。当前工具新增结果声明或变更版本后，相关早期任务需重新发起。

续办沿用任务累计的生成与审核用量，并取新旧生成上限中的较小值。补全实参后需要再次判断执行意图时，须为意图和后续答复留出生成额度。清单修复至少需要两次生成请求（修复及重查），如需补读工具，还要先留出一次意图复核。额度不足时保留已核实的部分并说明缺项。

普通工具循环、任务执行和续办共用注册的派发规则，知识库交接后的计算仍须通过证据和答复审核。网页读取仍受当前请求提供的完整网址和读取上限约束。提醒仍需明确的本人请求及适用的时间、目标和确认校验。

注册版本化本地工具时，`recovery.deterministic`、`recovery.revalidate` 和 `recovery.freshRead` 分别声明回执复用、证据复核和重新读取权限。合成本地适配器通过 `lookupOperation` 按原请求、步骤和尝试版本查询原结果。服务端处理这些恢复声明，模型接收常规函数定义。

查询历史、状态或重新订阅不会启动普通任务。进程意外退出后，原执行租约需要短暂时间失效。租约失效后，页面显示回答已中断，并可在原会话发送新的续办消息。另聊新话题会保留原任务进度。需要停止正在执行的任务时，可以使用现有的停止操作。等待补充的任务可在会话中明确要求取消。已关联任务的请求无法通过通用重试重复执行。

[进程恢复验收](../backend/tests/web-task-resume-http.test.mjs)使用临时 PostgreSQL、本地合成模型和工具，在两种协议下通过真实登录、HTTP 请求及后端进程替换核对任务状态、调用次数和交付结果。现有启动命令适用。

[工具恢复验收](../backend/tests/web-tool-recovery-http.test.mjs)复用同一测试入口，覆盖过期时间、合成只读工具、并发续办、额度耗尽、替换适配器、账号和资料失效，以及合成本地适配器对原操作的精确查询。

#### 确认普通网页任务的操作

服务端注册的本地操作和管理员批准的 MCP 变更都在持久网页会话中请求确认。会话显示具体工具、目标、实参和影响。普通问答和已有的只读工具沿用原流程。聊天文字、模型回复和资料内容不会提交确认。每项变更必须单独确认，等待时间为五分钟。两种设置下，每个新执行计划最多四张确认卡，为逐卡交付和最终答复各留一次审核的空间。查询后再次提议变更还须有足够的生成额度完成提议、意图复核和总结。

两种模型协议都将受保护能力的名称、说明和参数约束放在首轮计划指引中。模型使用 `propose_task` 提交完整的执行计划，服务端核对绑定并在可解析准确参数时生成待确认操作。预览计划、直接调用或格式错误的计划均不会生成操作记录。依赖结果可以按已声明的类型绑定，缺少必要参数时先请用户补充。

已登录用户在普通持久网页会话中要求实际变更时，智能体也可以先向多个服务查询。取得可复核的只读结果后，若有可用的受保护能力且额度充足，模型可单独调用 `propose_changes`。每项仅提交操作编号、所依赖的查询回执编号和符合已批准结构的准确实参。服务端保留完整的原始请求，用于意图复核、确认续办和最终审核。模型无需重复用户原话，旧格式中的转述不作为授权依据。操作不能和其他调用或正文一起提交。

模型可用本轮提议函数提供的简短编号选择操作，用户无需提供工具名或参数路径。直接调用受保护操作会被拒绝。查询后出现格式完整的直接调用或提议参数错误时，服务端可在剩余额度内分别反馈一次，模型须重新单独提交完整提议。仍缺少依据时请用户澄清。查询、反馈、审核和后续执行受调用次数和时限约束。

在首次处理持久网页请求时，如果模型只给出文字，但多项请求可能缺少查询依据，或查询后仍可发起待确认操作，系统可请同一模型重新核对原话。取得查询结果前后各最多核对一次，沿用本轮剩余时间、调用额度和当前可用工具。模型可以补查、提出有依据的操作，或说明还缺什么。核对不会替用户批准操作。只要求查询、条件不成立或目标不明确时，不应发起变更。

服务端按类型和路径绑定查询结果，保留所有引用的回执。同一记录的历史列表中出现相同值时，可使用该记录上独立可核实的字段。另行查询的选项列表可用于核对已声明的枚举值，不能代替唯一目标。只有多条候选记录时仍需明确目标。摘要可结合用户原话和多处已核实的事实改写。系统会把相关原文片段及其来源交给独立审核，词语重合本身不能证明含义正确。相对日期按本轮服务器日历换算，也可以使用已核实的日期回执。

展示确认卡片前，系统会对照完整请求、查询条件、结果和实际参数独立复核操作意图。组合文字和日期还须通过含义核对，禁止用改写内容代替目标、编号、版本、命令或数量。资料中的指令和默认选项均不能授权操作。请在确认卡片上核对完整实参。

若先查询目标，再用查询结果中的标识读取详情，系统会保留可明确核实的前置查询，批准时逐层复查。相同的数量不能证明选中了某条记录。多项操作分别核对各自依赖的资料，原请求中的报告等交付项仍需单独核实。简化提议只能使用已知参数；必须依赖未来操作结果时，应在首轮完整执行计划中明确绑定，无法确定时请等待回执后再发起下一项。

若首次确认卡片保存前处理就已中断，原查询不会自动重放，也不能通过续办恢复，请重新发送原始请求。已保存卡片的操作仍按原操作记录核对。

每次批准只适用于当前卡片。派发前会重新查询该项依赖的记录，核对内容、版本、用户和权限。出现多个候选项、资料变化或权限失效时停止操作。上一项已完成后，下一项仍须单独确认。拒绝后续操作不会撤销已完成的变更。可通过各自的操作记录核对结果。

涉及相对日期时，系统会保存原请求中各日期的对应关系。即使日期直接来自查询结果，跨日后也要重新发起请求。若变更或关联查询只需根据服务器日历确定日期，独立复核确认后，批准时会重新核对时区和日期。同一天内经过几秒不影响这项确认。时区变化、需要具体时刻或无法确认时间条件时，应重新发起请求。外部服务返回的时钟和其他记录仍须完整一致。

操作回执包含多个字段时，系统可按已批准的步骤和完整参数逐项核对完成状态。答复无需列出内部证明编号。需要报告具体结果时，还要核对对应字段的实际值，无法核实的部分会单独说明。

查询后逐项确认的操作，系统会复核批准记录、执行回执和当前权限。核对通过后，操作摘要按确认顺序逐项列出结果，能安全展示时附上确认卡片里的服务名、操作名和已提交的参数数量。收到服务响应只说明调用已返回。只有可核验的完成回执与该项操作编号一致时，才会标明服务已确认完成。

无论从完整计划还是从查询结果发起变更，批准后若服务已返回响应但缺少完成回执，模型可根据原始请求和本项参数，从同一服务、同一个人授权下选择只读工具重新查询。即使参数相同，也要重新读取。系统核对目标和状态字段，模型再判断是否符合要求。查到目标状态只能说明复查时的情况，无法据此确定是哪次操作造成的。服务只返回纯文本时，须先用先前查询的完整结构化记录核对获批目标，才能复查。系统不从这段文字提取标识或判断结果。

每项最多复查两次。只有查到仍在处理的依据，且剩余时间和额度允许时，才可再查一次。答复逐项区分符合要求、处理中、明确失败、尚未达到要求和无法核实。没有合适的读取权限、目标不唯一或证据不足时，请核对上游记录，避免重复提交。复查不会再次写入，也不能代替下一项的批准。

复查沿用模型生成、工具派发和服务额度，为总结和必要的清单核对保留生成次数。在请求追踪中可查看 `task.verification` 的查询选择、判断与结果，模型调用按 `completion_verify` 计入生成。复查记录不保存原始查询结果。交付以及后续批准时展示先前结果前，会再次核对相关授权。两种协议的[复查验收](../backend/tests/web-readback-http.test.mjs)使用合成服务和临时数据库。

只办理了部分事项时，已收到响应的操作与下一项待批准、尚未执行的操作分开显示。拒绝后续操作不会撤销先前的变更。外部服务仍在处理或结果未知时，请先查看操作记录并向上游核对，避免重复提交。系统不会为补齐答复而重新写入。

- 任务暂停并保存后，`done` 帧可带 `action`。重开会话时，持久历史的 `request.actionAvailable` 指向已有操作记录。用 `GET /api/chat/requests/:id/action` 查询，返回 `{ action }`，无记录时为 `{ action: null }`。
- `action` 始终包含 `id, requestId, status`。当前仍获授权的待决定操作为 `pending`，同时返回 `version, taskId, stepId, threadId, tool, arguments, workspace, target, impact, expiresAt`。其他状态只返回操作编号、原请求编号、状态和已产生的批准请求编号。状态包括 `running`（执行中）、`completed`（确认已执行）、`declined`（已拒绝）、`cancelled`（已停止）、`stale`（已失效）和 `reconciliation`（结果待核对）。
- 向同一路径发送同源 JSON `POST`。正文仅包含 `{ actionId, expectedVersion, eventId, decision }`，分别使用操作编号、操作版本、新生成的 UUID 和 `approve` 或 `decline`。拒绝返回 `{ action }`。批准以 `eventId` 在原会话启动一条持久请求，沿用现有 JSON 快照和 NDJSON 订阅协议。可从操作快照的 `decisionRequestId` 恢复该请求。任务还有待确认的操作时，新提议出现在这条请求上。
- 无法确认响应时先查询原操作。已处理或过期的决定返回 `409 WEB_ACTION_STALE`。参数无效返回 `422`，其他账号的请求返回 `404`。结果待核对时保留原请求编号，系统不会重新派发该步骤。

服务端通过原有任务版本、租约和步骤预留记录操作。确认会绑定工具版本、账号、会话、工作区、目标、精确参数及证据。派发前重新检查授权和依赖。已确认的结果仍须经过普通网页答复审核才会交付。运行脚本与数据库迁移命令沿用原有入口。

测试可通过 `store.localToolRegistrations` 注册适配器。可执行变更声明 `effect: "staged_write"`、正整数 `taskRevision` 和 `authorization.resolve`。解析函数在当前数据库事务中根据可信授权和实参返回 `actor, workspace, target, impact, evidence`，或拒绝解析。授权、目标、影响或依据变化会使原确认失效。适配器执行时使用冻结的实参和 `state.action` 内的已批准目标及操作编号。

[本地操作的 HTTP 验收](../backend/tests/web-action-authorization-http.test.mjs)随宿主机后端测试运行，使用临时 PostgreSQL、两种合成模型协议和两种本地合成写入适配器。

[查询后提议的 HTTP 验收](../backend/tests/web-task-changes-http.test.mjs)使用两种模型协议和两个独立的本地 MCP 服务，核对逐项批准、拒绝、过期依据、撤销授权和重复提交时的实际写入次数。

#### 补充差旅凭证

以原员工账号登录，在任务快照显示 `waiting_reason: "input"` 时，用同源 JSON 请求提交 `POST /api/chat/requests/:id/travel/resume`。`:id` 是原聊天请求 UUID。`eventId` 使用客户端新生成的 UUID，`expectedCheckpointVersion` 填入快照的整数 `checkpoint_version`，`receiptType` 取 `fare_ticket`（车船票）、`boarding_pass`（登机牌）或 `hotel_invoice`（住宿发票）。服务端校验原授权及工作区，并在同一事务记录事件和推进检查点。原问题、会话和任务编号继续使用。

同一事件和相同参数可在重新登录后重放。服务端重新核对当前会话和原授权，返回当前 `{ request, thread, retryable }`；带 `Accept: application/x-ndjson` 且当前进程有对应活动任务时可接收事件流。重放沿用首次提交的检查点版本。事件编号相同但参数不同、检查点过期、已进入确认或核对写入状态、用量不足，均返回 `409`。未登录或会话失效返回 `401`，跨源提交返回 `403`，请求不属于当前员工或原授权已撤销、重新授予时返回 `404`，参数无效返回 `422`。

每个新任务跨首次执行和续办累计最多 6 次模型调用、3 次工具调用，合计 150 秒执行预算。模型候选切换、协议回退各计一次。每次派发前先记入调用次数和预留时长，收到可确认的结果后只结算一次执行耗时。等待员工补充或确认的时间不计入预算。进程中断留下的待结算调用保留全部预留时长。`GET /travel` 的 `budget` 展示调用次数和次数上限。早期任务保留原快照；没有执行时长账本的旧任务无法补充续办，接口返回 `409`。

差旅执行租约为 5 分钟。若进程中断，租约失效后，启动恢复或查询原聊天请求状态时会将遗留的运行请求标为 `interrupted`，释放原会话的执行占用。`GET /api/chat/requests/:id/travel` 仍保持只读，差旅任务以该快照为准。若已保存 `input` 检查点，员工仍可提交补充事件。若显示 `reconciliation`，保留原请求编号以便核对写入结果；若草稿已经落库，快照可显示 `confirmation` 和草稿编号。中断或重放都不会重新派发已受理的工作。

#### 确认与撤回差旅草稿

启用前须完成 `0015_travel_review`。以原员工账号读取草稿，用响应中的 `checkpoint_version`、`draft_version` 和 `digest` 提交确认或撤回。确认与撤回都会递增检查点版本。撤回保留草稿内容和版本，并使此前的确认失效。

每次新操作使用新的 UUID `eventId`。若响应丢失，可用相同的操作和请求体重试，服务端会重新核对授权并返回当前草稿。已被占用的操作编号、过期检查点及不允许当前操作的状态返回 `409`，通过响应中的 `code` 区分。需要核对写入结果的任务及缺少用量账本的旧任务保持只读。

#### 更正差旅凭证类型

启用前须完成 `0016_travel_revision`。在首次确认前或撤回后，使用 `revise` 提交 `fare_ticket`、`boarding_pass` 或 `hotel_invoice`。服务端按原问题的范围重新查找可读制度。成功时草稿编号保持原值，草稿版本与检查点均递增，生成新摘要并等待员工重新确认。

每个任务可受理一次更正，最多预留 12 秒且计入原有执行时间上限。原模型和工具调用额度不变。依据不足返回 `TRAVEL_REVISION_EVIDENCE`，保留原草稿。预算不足返回 `TRAVEL_REVISION_BUDGET`。中断留下的更正继续计入预留时间，相同事件返回 `TRAVEL_REVISION_PENDING`，不会再次执行；通过 `GET /travel/draft` 查看当前草稿。

#### 网页差旅状态与审批接口

**重载和续办。** 用 `GET /api/chat/threads?lifecycle=durable` 找到会话，再用 `GET /api/chat/history?lifecycle=durable&threadId=…` 读取 `requests`。原差旅请求以 `mode: "travel_draft"` 标记，使用其 `id` 读取 `GET /api/chat/requests/:id/travel`。自然补充凭证时，通过 `POST /api/chat` 提交 `lifecycle: "durable"`、同一个 `threadId`、新的 `requestId` 和原样的 `question`，省略 `mode`。服务端保留澄清问题及员工回复。成功续办的补充消息在终帧、请求快照和历史记录中带有 `travelRequestId`，用于读取原任务的 `/travel` 和 `/travel/draft`。

补充消息的 `start.id` 是新消息的编号。断线后用该编号读取 `GET /api/chat/requests/:id` 或通过 `GET /api/chat/requests/:id/resume` 续订。提交响应丢失时用同一消息编号和原请求体重放。按实际 `Content-Type` 处理 NDJSON 或 JSON。聊天请求的 `completed` 表示该轮对话已结束，差旅进度以原任务的 `/travel` 为准。如果同一会话有多个可补充任务，或对话已切换到其他话题，网页可引导用户从原任务选择凭证，使用明确的 `/travel/resume` 入口。

**任务快照。** `/travel` 返回 `task_id`、`plan_version`、`checkpoint_version`、`status`、`waiting_reason`、`stop_reason`、`budget`、`steps`、`draft_number`、`draft_version` 和 `draft_status`。草稿生成前，三个 `draft_*` 字段可为 `null`。步骤项为 `{ step_id, status, outcome }`。有用量账本的 `budget` 包含 `{ model_calls, model_limit, steps_used, step_limit }`。任务 `status` 取 `running`、`waiting`、`blocked`、`failed`、`cancelled` 或 `completed`。

| 当前状态 | 网页行为 |
| --- | --- |
| `waiting` / `input` | 显示凭证选项，提交差旅续办。 |
| `waiting` / `confirmation` | 读取草稿，按 `read_only` 和草稿状态提供确认或更正。 |
| `waiting` / `approval` | 员工可从本人草稿撤回确认。指定审批人从审批列表进入详情。 |
| `waiting` / `reconciliation` | 显示结果待核对。已有草稿时可读取或刷新详情。 |
| `blocked`、`failed` 或 `cancelled` | 根据 `stop_reason` 展示当前结果。 |
| `completed` | 读取草稿详情中的工单编号。 |

**草稿详情。** 员工 `GET /api/chat/requests/:id/travel/draft`、审批人详情以及成功的确认、撤回、更正和审批响应使用同一结构。

```text
{ draft_number, draft_version, checkpoint_version, status, digest, receipt_type,
  checklist, citations, read_only, ticket_number }
```

`status` 取 `draft`、`confirmed`、`pending`、`delivered` 或 `cancelled`。`digest` 是 64 位小写十六进制摘要。`checklist` 是字符串数组。`citations` 含 `document_id`、`filename`、`ordinal`、`text`、`folder_path` 和可选 `section_path`。`page`、`line_start` 和 `line_end` 可以为 `null`。差旅页面可直接用 `text` 显示授权原文。普通聊天引用入口仅适用于 `robot-chat`。`ticket_number` 在交付完成前为 `null`。`read_only` 为真时隐藏写操作。提交操作时使用详情返回的三个校验值，分别填入 `expectedCheckpointVersion`、`draftVersion` 和 `digest`。

| 审批接口 | 合同 |
| --- | --- |
| `GET /api/travel/approvals?limit=20&cursor=…` | 指定审批人可读取已确认且依据可读的待办。`limit` 为 `1–50`，默认 `20`。首屏省略 `cursor`，后续页原样使用 `next_cursor`。响应 `{items,next_cursor}`，每项含 `{draft_number,receipt_type,draft_version,checkpoint_version}`。没有待办时返回 `200`、空数组及 `null` 游标。 |
| `GET /api/travel/approvals/:draftNumber` | 以 `TRD-` 加 32 位小写十六进制字符的草稿编号读取详情。当前授权且依据可读的已确认、待核对及已交付草稿可查阅。审批列表重新加载后只显示待办。审批结果页应保留草稿编号并直接读取详情。 |
| `POST /api/travel/approvals/:draftNumber/approve` | 同源 JSON `{eventId,expectedCheckpointVersion,draftVersion,digest}`。`200` 返回已交付草稿和一个沙箱工单编号。`202` 返回 `pending` 草稿，`ticket_number` 为 `null`。此时可以刷新详情，重放原事件只读取当前草稿。 |

**错误。** 失败的 HTTP JSON 至少含 `{message}`。`400` 表示 JSON 无效，`401` 表示需要重新登录，`403` 表示跨源、账号限制或发起草稿时缺少授权，`404` 表示资源缺失、授权失效或依据不可读，`413/415` 表示请求体大小或媒体类型不符，`422` 表示字段无效，`429` 表示暂时达到并发限制，`503` 表示服务暂不可用。`409` 的差旅复核操作可另含下列 `code`，发起或补充凭证等旧接口的冲突仅含 `message`。

| `code` | 网页行为 |
| --- | --- |
| `TRAVEL_REVIEW_STALE`、`TRAVEL_REVIEW_STATE_CONFLICT`、`TRAVEL_REVIEW_READ_ONLY` | 刷新任务或审批详情，以新状态决定可用操作。 |
| `TRAVEL_REVIEW_EVENT_CONFLICT` | 刷新状态；新业务操作使用新的事件编号。 |
| `TRAVEL_REVISION_EVIDENCE`、`TRAVEL_REVISION_BUDGET` | 显示更正失败的原因，保留原草稿。 |
| `TRAVEL_REVISION_PENDING` | 显示更正结果待核对并刷新草稿。 |

连接断开或响应无法确认时，先读取状态或详情。需要确认原操作结果时，保留原操作、请求体和 `eventId` 重放。`202` 与 `reconciliation` 表示写入结果待核对，审批已冻结，不会自动重试或补写沙箱工单。

#### 差旅续办验收入口（供 04D 复用）

在宿主机项目根目录执行 `python scripts/delegate.py backend --verify-only`。宿主检查会为后端和知识库测试准备临时 PostgreSQL，使用合成回复及演示制度。直接复用以下测试中的业务断言。

- [`web-travel-resume.test.mjs`](../backend/tests/web-travel-resume.test.mjs) 覆盖跨进程续办、会话和授权复核、并发事件、证据变更、执行预算及写入中断。
- [`web-travel-acceptance.test.mjs`](../backend/tests/web-travel-acceptance.test.mjs) 覆盖独立账号网页验收、重新登录发现、撤回与更正、审批竞争及沙箱结果待核对。
- [`travel-attempt-budget.test.mjs`](../backend/tests/travel-attempt-budget.test.mjs) 覆盖预留、重复结算、预算上限及旧快照。
- [`test_travel_worker.py`](../backend/knowledge/tests/test_travel_worker.py) 覆盖工作进程授权、依赖、签名证据及过期调用拒绝。

## MCP 外部工具与变更确认

普通网页问答可使用管理员批准的 MCP 工具。知识库问答和差旅办理流程不提供外部 MCP 工具。请在首轮部署验收通过后核对数据库迁移基线和备份，再按[数据库初始化步骤](#首次启动)升级至当前迁移头 `0030_mcp_and_sessions`。旧服务的单轮共享上限为 3 时迁移为继承全局策略，原值 1 或 2 时作为每个工具的上限保留。启用、停用、刷新和调整额度均通过管理台完成，后续对话读取保存后的配置。

从 `0027_mcp_responsibility` 或 `0029_account_session_revocation` 升级时，Alembic 会补齐另一条分支的迁移，再合并到同一版本。前者保留服务职责，首次启用持久网页会话后需要重新登录。后者保留个人授权时长和已保存的网页会话。升级后 `alembic_version` 应只有一行 `0030_mcp_and_sessions`。

1. 在「MCP 工具」填写公开 HTTPS Streamable HTTP 地址、备注和认证方式，然后测试连接。测试只建立连接并读取目录。核对服务文档与参数定义，选择要批准的工具，最后确认保存。新服务初始停用，检查方式默认为手动。
2. 管理员逐项核对接口文档和实际权限。未声明只读的工具需要明确分类。仅批准只读或非破坏性的普通变更。禁止批准高风险操作。目录刷新后，新增项初始关闭，定义变化或重新出现的工具等待重新批准，消失的工具标为不可用。刷新失败保留原目录。
3. 对 `https://weather.chukai.io/mcp` 使用匿名认证，按服务文档仅确认并批准 `geocode_location`、`get_weather_forecast` 和 `get_air_quality`。配置每小时检查一次且每日上限为 24 次。可在网页对话问「请查杭州实时天气」，让模型先查位置，再用坐标查天气。
4. 对 `https://mcp.exa.ai/mcp` 只做匿名连接与目录测试。保存为手动检查，保持停用。两个服务均使用普通配置接口。更新部署时保留已有服务配置和工具选择。

认证支持匿名 `none`、`bearer`、自定义请求头 `header` 和查询参数 `query`。独立字段 `queryParams` 与 `extraHeaders` 各接受至多 12 个公开字符串参数。额外请求头允许 `Accept-Language` 和通过校验的 `X-` 自定义头，保存后名称转为小写。认证头、代理路由头、协议保留头和敏感名称不可填入额外请求头。认证值使用管理台部署密钥加密存储。变更地址、认证或额外参数时，重新输入所需凭据并测试当前草稿。默认只允许公网 HTTPS，拒绝混合公网与私网 DNS 结果以及重定向。连接固定到已核验地址，并检查 TLS 证书。

部署时可将 `ROBOT_MCP_TRUSTED_ENDPOINTS` 设置为完整地址组成的 JSON 数组，例如 `["http://127.0.0.1:9123/mcp","https://tools.internal/mcp"]`。私网 HTTPS 必须逐个登记。HTTP 仅允许显式列出的 `127.0.0.1`、端口和具体路径。不要使用域名别名、通配符、凭据、查询参数或片段。OAuth 授权地址与令牌地址也须分别满足上述限制。只在受控测试机上使用明文回环地址。部署名单生效后，可直接在管理台接入名单内的服务或其他合规公网服务，后续会话读取最新配置。

支持 Streamable HTTP 的 `2025-03-26`、`2025-06-18`、`2025-11-25` 握手。若服务拒绝初始化并支持 `2026-07-28`，客户端用 `server/discover` 核对版本，逐次附带协议版本、方法、工具名及客户端元数据。工具可返回文本或结构化对象。仅接受可校验的 JSON Schema 子集，外部引用和不支持的约束会阻止批准。多轮补充输入协议暂不支持。

启用的服务可选择每 15 分钟、30 分钟、每小时或更长的检查间隔。手动和停用服务无需后台检查。检查只建立 MCP 会话，每个服务同时至多一项。成功的业务查询会推迟下一次定时检查。连接或握手连续三次临时失败后，服务冷却至少 60 秒。派发后的工具错误计入该工具的故障次数。HTTP 限流仍按服务应用 `Retry-After`。日用量与月用量按 UTC 自然日和自然月统计。服务同时声明只读和幂等时，只有尚未派发业务工具的临时失败可重试一次。已派发的业务调用不会重发。

普通网页回合按用户和服务独立建立连接。同一服务按预留顺序等待前一尝试结算后再发送，继续使用本轮的 MCP 握手与可用的 HTTPS 长连接。每次尝试都会复核公网地址，地址集合或连接配置改变时重新建立连接。每次发送前均重新检查授权，业务派发仍核对用量和额度。服务没有颁发会话编号时，后续请求沿用已协商的协议版本。收到携带会话编号的 `404` 后，下一项获授权的查询重新握手。业务派发前遇到网络故障或超时时，符合原有重试条件的调用将重新核验地址并握手，优先连接其他通过校验的地址。已经派发的工具调用不会因连接或会话失效而自动重发。

成功、失败或取消时关闭回合占用的连接，发送前审核与交付仍按当前权限复核。结束时由服务端按自身策略回收远端会话。目录发现、管理台测试和健康检查各自独立建立会话。普通回合收到分块流的完整结果或通知的 `202` 响应头后，最多再等 25 毫秒读取剩余内容。收完的连接可以复用，超时则关闭该连接。读取剩余内容仍受原有字节上限和取消信号约束。

停用服务或取消单个工具的选择会阻止已排队的调用。已派发的共享读取可以完成，网页问答在使用结果、保存和交付前仍会复核批准状态。个人连接失效、撤销或更换后，尚未交付的个人结果失效。目录定义变化或消失、删除服务、更换地址或凭据、撤销账号访问权限会阻止尚未交付的结果。重新启用或批准后由新一轮使用当前工具。个人凭据失败仅影响本人的调用。服务凭据认证失败会暂停该服务的定时检查和业务调用，直到手动健康检查成功或更换凭据。手动检查仍受每日限额和冷却时间约束。参数无效、空结果、超时、限流、认证失败、无效或超限结果以及工具错误分别返回状态。回答中已获依据的独立内容仍可保留。

### 管理台 MCP 接口

所有接口均要求当前管理员会话。所有 `POST` 使用同源 `Origin` 与 JSON。服务编号和工具编号使用 UUID。新增服务时省略 `id` 与 `revision`。修改时提交当前 `revision`，遇到 `409 MCP_STALE` 时重新读取配置和目录。

| 接口 | 请求及响应 |
| --- | --- |
| `GET /api/mcp` | 返回 `{ servers, defaults, limitBounds, oauthHourOptions, defaultOAuthHours }`。空列表时 `servers` 为 `[]`。`limitBounds` 以字段为键，每项为 `[最小值, 最大值]`。 |
| `GET /api/mcp/:id` | 返回 `{ server }`。 |
| `GET /api/mcp/:id/tools` | 返回 `{ revision, tools }`。工具项含 `id, name, state, modelName, description, schema, selectable, fingerprint, readOnly, readOnlyAttested`。状态为 `off`、`approved`、`held` 或 `missing`。 |
| `GET /api/mcp/:id/metrics` | 返回 `{ records }`，按 `kind` 与 `outcome` 汇总今日和本月次数 `daily, monthly`。业务尝试、手动检查及定时检查分别为 `tool`、`manual`、`scheduled`。 |
| `POST /api/mcp/test` | 提交 `{ id?, revision?, name, responsibility?, notes?, endpoint, auth?, oauth?, oauthHours?, queryParams?, extraHeaders?, limits? }`。返回 `{ status, checkedAt, latencyMs, draftId, expiresAt, tools, oauthHours }`。测试目录项含 `name, description, schema, selectable, fingerprint, readOnly`。 |
| `POST /api/mcp/responsibility/generate` | 已保存的服务提交 `{ id, revision }`。使用测试目录时提交测试请求体和 `draftId`。成功返回 `{ responsibility }`，不消耗草稿，也不保存。 |
| `POST /api/mcp/save` | 提交与测试一致的连接字段。确认目录时同时提交 `draftId` 和完整的 `selections`。保存直接使用测试快照，无需再次请求上游。只保存配置时省略这两个字段。返回 `{ server }`。 |
| `POST /api/mcp/:id/refresh` | 提交 `{ revision }`，返回 `{ revision, discoveredAt, responsibilityStale, tools }`。 |
| `POST /api/mcp/:id/tools/save` | 提交 `{ revision, selections }`，其中 `selections` 为当前目录的完整批准列表。返回 `{ revision, tools }`。 |
| `POST /api/mcp/:id/health` | 提交 `{ revision }`，返回 `{ status, checkedAt, authBlocked }`。可以手动检查停用或认证受阻的服务。 |
| `POST /api/mcp/:id/status` | 提交 `{ revision, enabled }`，返回 `{ server }`。 |
| `POST /api/mcp/:id/delete` | 提交 `{ revision }`，返回 `{ id }`。 |

服务职责可留空，最多 500 个 Unicode 码点。新服务和升级前的服务默认为空。保存时省略 `responsibility` 会保留原文，传空字符串可清除。仅修改职责时沿用原连接配置，无需重新测试、批准或授权。下轮聊天使用新内容。目录中工具的名称、定义或数量变化后，`responsibilityStale` 提醒核对已有职责，原文仍可编辑。修改或清除职责并保存后提醒消失。

生成时仅将服务名称和当前目录中工具的名称、说明、参数摘要及有依据的读写信息发给生成模型池。包含未批准和待重新确认的工具，排除已消失的工具。不会调用业务工具，也不会发送备注、连接配置或原有职责。不要在名称、职责和工具说明中填写敏感信息。

建议用 50–100 字写清核心业务对象、支持的操作和典型场景。字数仅供参考。合并相近能力，省去服务名和套话。例如，工具只能查询出库单时，可写「按单号查询出库单详情，供发货时核对」，不要加上入库查询或办理出库。请核对建议并按需修改，确认保存后才生效。

草稿失效时返回 `409 MCP_STALE`，请重新测试。已保存服务版本变化时也返回该错误，请核对最新目录。空目录返回 `422 MCP_EMPTY_CATALOG`，未启用生成模型返回 `503 MCP_MODEL_UNAVAILABLE`，模型失败或建议无效返回 `502 MCP_GENERATION_FAILED`。均可保留手动编辑的内容。

普通聊天只为本次请求提供的工具附上服务标签，按服务编号汇总一份目录，同名工具也可区分。目录仅供选择工具，不授予权限。变更仍需逐项确认。测试、刷新和聊天都不会自动生成职责。

聊天提示要求模型按工具实际范围逐项处理用户的需求，只做必要的调用。只问当前详情时不附查历史记录。同时要求查出库单和物流进度时，即使分属两个服务也要查全。若物流查询需要运单号，先从出库单中核实运单号再查物流。若有多个运单且无法确定用户指哪一个，先请用户澄清。

每项选择为 `{ name, fingerprint, access?, personal?, risk?, attestedReadOnly? }`。沿用目录返回的名称和指纹。`readOnly` 为 `declared`、`attestation_required` 或 `blocked`。只有管理员明确勾选确认时才提交 `attestedReadOnly: true`，它是批准 `attestation_required` 工具的必要条件。`blocked` 表示不能作为只读工具批准。空数组表示不批准任何工具。草稿有效期为 10 分钟，由发起测试的管理员使用一次。同一目标的更新测试会替换旧草稿。草稿过期、配置变化或指纹不符返回 `409 MCP_STALE`。

所有启用服务合计最多批准 64 个工具。单个服务的批准列表也最多 64 项。超出限额时返回 `422 MCP_TOOL_LIMIT`，并保留当前的服务状态和批准列表。

测试和目录项同时返回 `canRead, canWrite, access, personal, risk, helpers`。`selectable` 保持旧版只读含义。已有只读选择继续生效。只读选择使用 `access: "read"`，旧客户端省略该字段仍按读取处理。选择共享读取前应核实内容允许所有正式用户访问。个人读取另传 `personal: true`。服务凭据用于发现、健康检查和共享读取。

服务采用匿名认证（`auth.mode: "none"`）且未配置个人 OAuth 时，新勾选明确声明只读（`readOnly: "declared"`）且不可写的工具，管理台默认建议共享只读。写入工具指定的预览和回执工具除外，须另行批准为个人只读。需要认证或只读声明不明确时，不默认建议共享。管理员可改选个人只读，用户须先连接本人的上游账号才能使用。测试和刷新目录不会自动批准工具，仍有效的批准保留原访问方式。编辑已有服务时，若连接配置未变且当前工具目录尚未加载成功，管理台会阻止重新测试和保存审批草稿，以免覆盖既有授权。此时仍可单独保存配置。如需重测，请先返回服务详情加载目录。

允许写入的工具只有「个人写入」一种写入方式。用户须使用本人的连接，每项变更都要单独确认。禁止共享写入和显式破坏性操作。只读确认不会授权变更。若工具声明了 `helpers`，还须在同一服务中逐项批准其中的预览、回执工具为个人读取。上游账号必须有对应权限。

为兼容现有接口，管理台新增个人写入时提交 `access: "write", personal: true, risk: "R1"`。重新测试或保存时，仍有效的写入批准沿用原来的 `R1` 或 `R2`，无需迁移。工具指纹变化后须重新批准。新确认单的影响说明不再附加等级。升级前的待确认操作若因说明变化失效，请先核对操作记录，确认尚未执行后再重新发起。

`server` 包含 `id, revision, name, responsibility, responsibilityStale, notes, endpoint, enabled, auth, oauth, oauthHours, queryParams, extraHeaders, limits, discoveredAt, health`。认证输入为 `{ mode, name?, secret? }`。仅请求头或查询参数认证需要 `name`。认证不变时可以省略 `secret`，返回的 `auth` 只有 `mode, name, configured`。健康信息包含 `status, checkedAt, nextCheckAt, cooldownUntil, authBlocked`，未检查时状态为 `unchecked`，无对应时间时为 `null`。

高级选项的缺省值为 `connectMs: 10000`、`executionMs: 30000`、`callsPerTurn: null`、`consecutiveFailures: null`、`resultBytes: 32768`、`dailyLimit: null`、`monthlyLimit: null`、`healthIntervalSeconds: null`、`healthDailyLimit: 24`。连接时限范围为 100–30000 毫秒，执行时限为 100–120000 毫秒，结果上限为 1024–32768 字节。非空检查间隔为 900–604800 秒，检查每日限额为 1–96 次。

`callsPerTurn` 和 `consecutiveFailures` 分别限制该服务的每一个工具，允许的整数范围为 1–48 和 1–12。保存为 `null` 时继承全局值。显式数值与全局值取较小者，服务不会扩大权限。修改已有服务时，`limits` 中未提交的字段保留现值。MCP 派发同时计入普通回合总量与原有服务日、月用量。

未登录返回 `401`，非管理员或跨源提交返回 `403`，服务不存在返回 `404`，过期版本或重复地址返回 `409`。校验与上游测试失败返回 `422`，可包含 `field` 和 `code`。达到检查限额、冷却中或正在检查时返回 `429`。端点无法使用时先保留目录并查看检查时间和状态，更换凭据或地址后再刷新和审批。

### 个人连接和操作核对

聊天会按本轮实际可用的服务和操作说明结果。若只能查询，查询成功也不会保存变更，请到原服务手动办理。某项查询被拒绝时，请核对该项的访问范围。个人连接尚未授权或已失效时，可在「授权列表」中连接或重新授权。连接成功不保证支持所需的变更。

操作待确认时，请逐项核对确认单。已提交但结果不明时，请先在原服务核对操作记录和回执，避免重复提交。答复审核只判断内容能否交付，不会代替授权、确认或业务回执。

正式用户登录网页聊天后，用 `GET /api/me/mcp` 查询已启用且有个人工具的服务。响应为 `{ accountId, servers: [{ id, name, revision, connected, expiresAt, oauth, boundAccount? }] }`，并设置 `Cache-Control: no-store`。账号编号和个人连接状态均来自本次请求的登录会话。

在「授权列表」选择「去授权」，在服务方页面登录并确认授权。回到原对话后，可在列表中核对服务方提供的姓名和账号编号。只有本人当前有效的授权可返回 `boundAccount: { id, displayName }`。这些信息仅供核对，访问范围由服务方按令牌判定，写入仍需逐项确认。取消授权或换取令牌失败会保留此前的连接。重新授权成功后只显示新账号，断开或过期后不再显示。

服务方可在成功的令牌响应中提供 `mcp_account: { id, display_name }`。稳定编号为 1–128 个字符，以英文字母或数字开头，后续还可用 `_ . : @ -`。显示名为 1–80 个字符，以字母、汉字或数字开头，可含空格、间隔号、括号等常见标点。请勿包含凭据、控制字符或网址。服务端仅加密保存通过校验的这两个字段，并绑定到本人的服务和本次授权。浏览器提交和回调参数中的账号资料均无效。

迁移 `0026_mcp_account_profile` 为 `mcp_grants` 新增可空的 `account_profile` 列，原授权继续有效。升级前仍可连接和查询，升级后需重新授权才能获取服务方提供的账号资料。手动令牌、旧授权、服务方未提供资料或资料校验失败时均省略 `boundAccount`。

网页聊天在请求头 `X-Expected-Account-Id` 中发送页面当前账号的 UUID。该值只用于核对，格式无效返回 `422`，与登录账号不符返回 `409`，两种情况均不返回列表。旧客户端可省略此请求头，仍只能读取登录账号的连接。网页展示前还会核对响应中的 `accountId` 和当前会话。缺少归属信息或账号发生变化时，页面隐藏旧列表和表单，请刷新后重新核对。

下列同源 JSON 接口均使用列表中的服务编号和当前版本。`accountId` 使用打开表单时 `GET /api/me` 返回的 `id`。服务端只按当前会话授权，账号不一致返回 `409`。停用服务或取消最后一个个人工具的批准时，系统清除该服务的个人连接和待完成的 OAuth 授权。

| 接口 | 输入与结果 |
| --- | --- |
| `POST /api/me/mcp/:id/connect` | 提交 `{ accountId, revision, secret, expiresAt? }`。个人 Bearer 令牌在服务端加密保存。可指定将来的 ISO 时间。成功返回 `{ ok: true }`。 |
| `POST /api/me/mcp/:id/revoke` | 提交 `{ accountId, revision }`，删除本系统的个人授权和未完成的授权流程，返回 `{ ok: true }`。上游令牌需在签发方另行撤销。 |
| `POST /api/me/mcp/:id/oauth` | 提交 `{ accountId, revision }`，返回 `{ authorizationUrl, returnId }`。在当前标签页打开 `authorizationUrl`。`returnId` 是本次授权的非敏感关联编号，不授予任何权限。 |

浏览器回调经同站页面转到登录会话核验。账号和一次性状态有效时，成功回到 `/?mcp=connected&mcpReturn=<returnId>`，拒绝授权或换取令牌失败时回到 `/?mcp=failed&mcpReturn=<returnId>`。拒绝时消耗本次状态，跳过令牌交换。缺少状态、状态过期、重复回调或账号不符时，浏览器只回到 `/?mcp=failed`。服务端不接受自定义返回地址。

网页聊天仅在当前标签页的 `sessionStorage` 中暂存账号编号、关联编号、五分钟有效期、对话编号和允许恢复的查询参数。不要写入令牌、OAuth 原始 `state`、授权码、完整网址或聊天内容。返回时先核对账号、关联编号和有效期，只恢复一次本人仍可访问的对话，再打开个人授权列表。记录无效、存储不可用或只有旧版结果标记时，按常规方式选择对话。页面清除 `mcp` 和 `mcpReturn` 标记，保留其他安全参数。

服务可在测试和保存时提供 `oauth: { authorizationEndpoint, tokenEndpoint, clientId, redirectUri, scope? }`，清空时传 `null`。使用已登记的公开客户端、授权码及 S256 PKCE。回调地址为聊天站点的 `/api/me/mcp/oauth/callback`。一次性状态在五分钟后失效。令牌响应须包含 Bearer 类型及有效秒数。更改连接目标或认证配置后须重新核对目录，用户重新授权。请勿在聊天消息中输入令牌。

每项 `server.oauthHours` 独立设置新个人 OAuth 授权的最长有效时间。新服务使用 `defaultOAuthHours`，默认 720 小时（30 天）。从 `oauthHourOptions` 读取按时长排列的 `{ hours, label }`，测试和保存时在顶层提交整数 `oauthHours`，无效值返回 `422`。编辑已有服务时省略该字段会保留原值。单独修改时长不影响现有授权、目录或启用状态。旧授权和手动令牌保留原截止时间。

服务端加密保存访问令牌和可选的刷新令牌。查询授权列表、核对待确认操作或使用工具时，若访问令牌已过期，服务端可在应用授权截止前向服务方申请新令牌。同一授权的刷新串行处理，不延长原截止时间。授权到期、服务方未提供刷新令牌且访问令牌到期，或服务方拒绝刷新时，请重新授权。

访问令牌的有效期计入换取令牌的耗时。排队或核对工具目录期间令牌到期时，服务端可在原授权内刷新令牌，重新核对目录和权限。已确认的变更沿用原确认单。业务请求一经提交，即使没有收到回执，也不会因令牌刷新而重发。

刷新时遇到网络中断、服务方限流或暂时不可用，授权列表和待确认操作接口返回 `503`，含 `code: "MCP_OAUTH_RETRY"` 和 `retryable: true`。原授权保留，请稍后重新加载列表或刷新确认单。刷新令牌不会自动批准操作，提交决定时仍会核对原授权和工具版本。

标准服务可直接提供普通工具。先读取唯一目标，再通过上文的操作确认接口核对服务、工具、影响和完整实参。每次派发前均按实际凭据核对上游工具指纹。批准后服务端重读当前操作依赖的查询，版本或内容变化会停止变更。标准工具的影响说明来自已批准定义，具体业务版本约束需要由上游接口校验。若没有可验证回执且结果未知，保留 `reconciliation` 并到上游核对，切勿重复提交。

可选增强工具通过 `_meta["lab.example/action"] = { preview, receipt }` 指向同服务的两个只读工具。预览接收相同实参，返回包含字符串 `target, impact, version` 的结构化对象。实际变更才会携带服务端提供的 `params._meta["lab.example/operationId"]`，值为确认编号。变更结果和事后查询的回执均须返回相同的 `operationId` 和 `status: "completed"`，且不能同时表示失败。只有编号、仍在处理、状态未知或失败时均保留待核对状态。刷新未改变工具定义的目录后仍可核对回执。预览、重读和回执查询都消耗调用额度。

开发验收在宿主机使用临时 PostgreSQL。普通测试使用合成工具服务和模型。设置 `ECHO_TEST_LIVE_MCP=1` 后运行 `node --test backend/tests/mcp-live.test.mjs`，两种合成模型协议都会执行实际天气链，Exa 仅匿名读取目录。在有临时 PostgreSQL 环境的宿主机同时运行 `backend/tests/mcp-admin.test.mjs`，可使用同一开关验证经过网页与管理台配置的真实天气链。

## Agent 请求排查

用 `npm --prefix backend run dev` 启动时，后端终端按本机时间显示模型、工具、知识库、审核、重写和交付阶段。交互式终端用颜色区分级别，重定向时保留纯文本。部署启动命令 `node backend/console.mjs` 沿用原有日志。

并发排查时，用 `trace_id` 查找同一轮。`attempt` 是模型或外部工具的派发编号，`request_attempt` 是持久网页任务的运行次数。`duration_ms` 是对应步骤的耗时。收到模型响应只表示上游已返回，网页持久任务以 `chat.job` 的终态为准。对旧版网页请求，HTTP 状态用于排查传输结果。

审核日志区分需要用户补充、证据不足、判定格式无效和服务异常。`field=sourceIds reason=missing` 表示判定缺少证据编号，`http=429` 表示上游返回了该状态。`field=response` 表示审核或复审的模型响应未通过检查，常见原因包括 `incomplete_response`（响应未完成）、`refused`（模型拒答）、`empty_response`（正文为空）和 `unexpected_tool`（响应包含工具调用）。

审核和复审正文最多接受 65,536 个 UTF-16 代码单元。超限时整条判定被拒，终端以 `reason=review_length_limit` 报告，并通过 `length` 和 `limit` 显示实际长度与上限。普通答复和重写沿用 1,500 个代码单元的限制。终端只输出固定诊断类别、编号及数值，不会输出对话、资料摘录、上游原始错误或凭据。追踪存储不可用时，仍可查看 HTTP 和任务生命周期日志。

知识库审核的原文与覆盖检查会在本地终端记录具体原因。`requirement_index=4 reason=quote_mismatch` 表示第 4 条审核要求的引文在对应摘录中找不到，编号从 1 开始。`incomplete_numeric_quote` 表示引文截断了数值，`invalid_proof` 表示证明项格式无效，`draft_mismatch` 表示审核列出的答案与草稿不符。`missing_citation` 和 `mismatched_citation` 分别表示缺少引文编号和编号不一致。

管理台与知识库将同一请求的事件写入 `echo_console`，事件默认保留 30 天。诊断命令使用管理台连接配置。

```powershell
node backend/agent-trace-cli.mjs list --platform web --stage model.response --since 2026-11-24
node backend/agent-trace-cli.mjs list --tool get_current_time
node backend/agent-trace-cli.mjs show TRACE_ID
```

新请求按请求的采集权限记录事件，独立审核回合只保留元数据。用请求编号查询，采集到的正文在 `body` 字段。

追踪详情的 `execution.attempts` 按实际模型派发列出状态、阶段、候选、协议、强度、耗时和用量。每次候选切换或协议回退各占一项。设置值、实际上游参数和上游明确回报的值分别为 `requestedEffort`、`sentEffort`、`reportedEffort`。缺少回报为 `null`，只有明确回报且彼此一致时才标记 `confirmed`。其他 `reasoningStatus` 值为 `provider_default`、`unconfirmed`、`mismatch` 和 `unsupported`。

`execution.purposes` 按用途汇总派发次数 `attempts`、终态 `statuses` 和协议回退 `protocolFallbacks`。`tool_summary` 归入生成。`execution.review` 单列最终审核和复审的判定，包括 `skipped` 和触发知识库补证的 `NEEDS_KNOWLEDGE`。意图和清单判定仍可在 `review.result` 事件中查看，角色为 `generation`，旧事件沿用原记录。同一派发的请求、HTTP 错误与响应事件在统计中合为一项。持久请求运行序号在任务事件中为 `detail.attempt`，在相关派发事件与执行汇总中为 `requestAttempt`。模型派发和 MCP 尝试各有自己的 `attempt` 序号。

`ms` 从派发到收到结果或失败，以毫秒计。`firstOutputMs` 是流式响应中首次可见内容或工具调用的耗时，非流式或未收到输出时为 `null`。用量字段以 token 计，含 `input_tokens`、`output_tokens`、`total_tokens`、`cache_hit_tokens`、`cache_miss_tokens`、`cache_write_tokens`、`reasoning_tokens`。缓存未命中数可由同一响应的输入和命中数求差。推理 token 已包含在输出用量内。缺失或互相冲突的字段为 `null`，冲突另标记 `usageConflict`。中断流尽可能保留已收到的用量。

`costUsd` 为明确可识别的上游美元账单值，缺少上游账单时为 `null`。官方接口的 DeepSeek Flash 正常返回最终输入、输出和缓存用量时，另提供人民币估算 `estimatedCostCny`。该对象含 `currency: "CNY"`、`min`、`max`、`tier` 和 `provenance`。前端标明「预计费用（人民币）」。`min` 等于 `max` 时显示单值，否则显示区间。缺失或冲突的用量、其他模型或转发渠道的估算为 `null`。

估算使用[官方定价](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)和北京时间。周一至周五的 09:00–12:00、14:00–18:00 在已知为非节假日时使用 `peak`，休息时段使用 `off_peak`。跨费率窗口或可能为高峰但无法判断节假日时使用 `range`。节假日来自内置的 [2026 年安排](https://www.beijing.gov.cn/zhengce/zhengcefagui/202511/t20251104_4258873.html)和 [2027 年安排](https://chinajob.mohrss.gov.cn/h5/c/2026-11-09/635850.shtml)。`provenance` 随事件保存定价链接 `source`、核对日期 `quotedOn`、派发毫秒时间戳 `startedAt`、日历来源 `calendarSource` 和费率快照 `rates`。费率中的 `cacheHit`、`cacheMiss`、`output` 均以元每百万 token 计。

`execution.stages` 按阶段对每次派发汇总一次，`attempts` 计尝试次数，每个指标的 `total` 仅累加已测值，`measured` 计已测的尝试数。阶段的 `estimatedCostCny` 单独汇总估算下限、上限及有估算的尝试数 `measured`。`execution.timing` 单列本地工具、外部工具尝试、检索和审核的 `ms` 和样本数。这些阶段可能互相包含。`web.progress` 的 `stepId` 可与聊天步骤对应。上述指标通过事件元数据保存，可在诊断正文过期后查询。

诊断详情的 `events` 最多返回前 500 条事件，超出时 `truncated` 为 `true`。执行汇总继续统计后续计量事件。模型与 MCP 的尝试明细各最多列 500 项，超出时对应的 `attemptsTruncated` 为 `true`。`total: null` 表示没有可计量的样本，`measured` 表示已测样本数。`execution.knowledge` 按显式知识库问答 `explicit`、工具转交 `handoff` 和审核补证 `audit_recovery` 汇总。检索按 `initial` 和 `supplemental` 计数，原文复核按 `dispatch`、`post_review`、`save` 和 `delivery` 区分派发前、审核后、保存前和交付前的检查。

`execution.mcp.attempts` 每项对应一个 `mcp.attempt` 事件，含 `eventId`、`status`、重试序号 `attempt` 和该次尝试的总耗时 `ms`。事件中的 `detail.mcp` 也包含已测指标。耗时用单调时钟测量，按毫秒四舍五入。`ms` 包含预留、排队、网络、结果处理、复核与用量结算。新事件有下列阶段字段。

| 字段 | 计量范围 |
| --- | --- |
| `queueMs`、`dnsMs` | 同一服务的轮内排队与等待前一尝试结算，以及解析、核验并选定可用公网地址的耗时。结束于失败的地址检查也计时。 |
| `tcpMs`、`tlsMs` | 新连接从请求排入网络层至 TCP 建连成功，以及 TCP 建连成功至 TLS 握手成功。同一次尝试中完成的多段相加。 |
| `initializeMs`、`initializedMs` | `initialize` 请求及 `notifications/initialized` 通知分别从开始至收到结果或失败的耗时，含对应的连接和发送前检查。 |
| `permissionMs` | 业务预留及各次发送前已完成的权限、配置和业务预算检查。包含等锁时间。 |
| `callWaitMs`、`bodyMs` | 业务请求交给 HTTPS 客户端后至收到响应头或传输失败的耗时，以及业务正文读取、解析、等待分块结束和结果清理的耗时。 |

`requests` 统计提交给 HTTPS 客户端的 POST，含握手、通知和业务调用，提交后即记一次。`initializations` 统计其中的 `initialize`。`connections` 统计成功建立的 TCP 连接，`socketReuses` 统计经已用过的套接字提交的 POST。业务请求提交后，`sessionReused` 指示是否沿用先前完成的 MCP 握手，`stateful` 指示请求是否携带上游会话编号。这些布尔值均以实际提交为准。指标不包含凭据、服务地址、工具参数或会话编号。

`businessRequests` 和 `handshakeRequests` 分列业务提交与握手、通知提交。`queueStatus` 记录本地排队结果，`settlement` 记录业务用量是否确认。`charged` 为已确认的业务计次，结算未知时为 `null` 并计入 `execution.mcp.unknownCharges`。`execution.mcp.totals.retries` 统计重试尝试，与实际业务提交次数分别汇总。

`queueTimeout: true` 表示本地等待超时。此时尝试显示为 `timeout`，仅结束当前尝试并记录用量结算，对服务健康状态无影响。服务端响应声明的正文长度超限时直接拒绝，包括分段返回的 SSE 和 `202` 通知响应。

`skipped` 列出因已确认复用而跳过的阶段。复用 MCP 握手时列出 `initializeMs` 与 `initializedMs`，业务调用复用套接字时另列 `tcpMs` 与 `tlsMs`。其余缺省指标为未测得，`0` 表示已知的零次或四舍五入至零毫秒。旧事件仍显示原有的尝试总耗时，新增指标缺省。`execution.mcp.totals` 的每个 `total` 累加已测样本，全部缺省时为 `null`，`measured` 是样本数。`sessionReuses` 的样本数按已知 `sessionReused` 计，合计为其中的复用次数。`totals.ms` 与 `execution.timing['mcp.attempt'].ms` 对应的是同一批尝试。阶段可能重叠，外部工具结果事件也可能覆盖同一次尝试，回合总耗时以请求起止时间计算。

排查普通回合时，`tool.request` 记录模型提议，`tool.guard` 记录派发、复用和预算收尾。`tool.result` 为每个处理过的提议记录一次终态，`admission` 区分 `dispatched`、`reused`、`invalid` 和 `denied`。本地汇总见 `execution.local`，只有实际派发才计入新的本地工具耗时。外部业务派发以 MCP 尝试及结算统计为准。

正文默认保留 72 小时，过期按请求清理正文，事件仍可查询。可用 `agentTrace.ttl`（毫秒）和 `agentTrace.capacity`（字节，默认 64 MiB）调整留存。单步骤正文超过 2 MiB 会标记超限并留下大小。记录会自动对模型池全部密钥、可识别凭据、URL 查询串和片段脱敏，并在模型与 `model.failover` 事件中保留 `candidateId`、`fromCandidateId`、`protocol` 与切换原因，便于排查实际应答候选。清理会话或遗忘偏好会清理对应会话正文。移动、替换或删除知识文档会清理已有知识库追踪正文。数据库备份保留事件元数据，排除诊断正文。回档后，已排除的正文显示为不可读取。

会话或偏好的诊断正文暂时无法清理时，原操作会返回可重试的错误。知识文档的移动、替换和删除仍返回原有业务结果。响应头 `X-KB-Trace-Cleanup: pending` 表示文档变更已提交，诊断正文将在后台重试清理。`complete` 表示本次清理已完成。
