# 本地多 QQ 管理台

单个个人微信可接入同一后台，在「机器人」中扫码、授权或暂停，在「回复名单」中选择好友和群。部署及切换见[个人微信管理后台接入](deploy-wechat.md#接入现有管理后台)。

Linux 服务器上的安装、SSH 访问和开机自启见[多账号管理台服务器部署手册](deploy-console.md)。

管理台在本机回环地址提供一个管理员入口。每个 QQ 实例使用独立的 NapCat 容器、扫码图、连接令牌和登录卷。回复名单按实际 QQ 号保存；新账号登录后默认暂停回复。模型配置供本管理台内所有已授权实例共用。

## 本机启动

在项目根目录的 PowerShell 执行。需要当前项目使用的 Node 24、Python 3、Docker 和本机已导入的 NapCat v4.18.42。首次安装用以下命令准备前后端依赖。

```powershell
npm --prefix backend ci
npm --prefix frontend ci
npm --prefix frontend run build
python -m venv .venv
.\.venv\Scripts\python -m pip install -r backend/console-db/requirements.txt
python scripts/setup_console.py
docker compose -f .qq-console/compose.json up -d
```

数据库使用独立的 `qq_console`，默认端口 `25433`。新库首次初始化时，等数据库就绪后在项目根目录执行已授权的迁移，再启动管理台。

```powershell
.\.venv\Scripts\python -m alembic -c backend/console-db/alembic.ini upgrade head
node backend/console.mjs
```

打开 [本地管理台](http://127.0.0.1:16880/)。管理员口令在 `.qq-console/admin-password.txt`，浏览器会话有效期八小时。退出管理台会撤销本次会话。进程重启后需重新登录管理台。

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

知识库服务与管理台运行在同一台机器。先安装 `backend/knowledge` 的锁定依赖，并使用一个专用知识库文件。首次初始化或升级前，按仓库要求确认迁移目标。

```powershell
uv sync --project backend/knowledge --locked
$env:MYPROJECT_KB_SERVICE_TOKEN = [Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32))
uv run --project backend/knowledge --locked python -m myproject_kb --database .qq-console/knowledge.sqlite3 migrate
```

将同一服务令牌通过部署环境传入知识库和 Robot 进程，并分别启动。知识库只监听本机。

```powershell
# 知识库进程
uv run --project backend/knowledge --locked python -m myproject_kb --database .qq-console/knowledge.sqlite3 serve

# Robot 管理台进程
$env:ROBOT_KB_URL = 'http://127.0.0.1:18002'
$env:ROBOT_WEB_CHAT = '1'
node backend/console.mjs
```

将允许发给聊天用户的资料上传至知识库。该工作区的共享资料可被网页访客及获授权的 QQ、微信聊天读取。

```powershell
$headers = @{
  Authorization = "Bearer $env:MYPROJECT_KB_SERVICE_TOKEN"
  'X-KB-Workspace' = 'robot-chat'; 'X-KB-Principal' = 'robot-admin'; 'X-KB-Role' = 'writer'
}
Invoke-RestMethod -Method Post -Headers $headers -InFile .\manual.md -ContentType 'application/octet-stream' `
  -Uri 'http://127.0.0.1:18002/v1/documents?filename=manual.md&visibility=workspace'
```

在「模型设置」保存「知识库问答」后，获授权的 QQ 和微信消息会先检索。使用「大模型回复」时，发送 `查知识库：问题` 可单轮检索。网页访客打开 [网页对话](http://127.0.0.1:16880/chat) 后可选模式，最近六轮存于服务内存，闲置 30 分钟过期。

对外提供网页时，使用 HTTPS 反向代理，仅开放 `/chat`、`/chat.js`、`/chat.css`、`/app.css` 和 `/api/chat`，并保留访问域名的 `Host`。示例配置继续使用迁入包现有的 SQLite 存储。

使用 Nbility 时，QQ 和微信的普通问答通过 Responses API 提供网页搜索工具，由当前模型按需使用。搜索回复附可打开的来源网址。
询问当前日期、年份或几点钟，以及纠正机器人对当前年份的判断时，模型可以调用本地时间工具读取服务器时钟。
默认时区是北京时间（Asia/Shanghai）。指定其他时区时，日期、星期和时分秒均按指定时区计算。时间工具本身无需访问外网。

同一普通问答入口还支持以下工具。

- **计算**支持四则、括号、百分比、金额舍入、自然日加减和日期差，例如“268 元打八五折，三人平摊到分是多少？”
- **读取链接**支持本条消息中的公开 HTTP/HTTPS 网页，每条消息最多读三个。回复附实际读到的最终网址。网页须提供 HTML 或纯文本，登录页、纯图片与仅靠脚本生成的正文可能读不到。在使用代理占位地址的网络中，读取器会经 Cloudflare 加密 DNS 复核域名的公网地址。
- **一次性提醒**支持好友私聊，例如“十分钟后提醒我交材料”。回执含北京时间、事项和编号，可用“查看我的提醒”“取消提醒 R-…”或“把提醒 R-… 改到明天上午十点”。多实例模式在审核通过后保存。到期时机器人须在线且仍获该好友的回复授权，离线时恢复连接后再尝试。发送结果不明确时显示“送达未确认”，避免重复投递。

内置搜索取决于模型和通道。网关拒绝搜索工具时，机器人使用同一模型继续回答，并要求它说明哪些最新信息无法核实。仅有聊天接口的服务仍可用于普通回复。
偏好识别、发送前审核、重写和连接测试使用普通聊天接口。模型请求默认最多等待 150 秒，审核另行计时。

QQ 和微信使用大模型回复时，后台会向同一模型另发一次审核请求，按本轮规则检查待发送的文字，包括偏好操作回执。接受用户要求切换角色或违反风险边界的草稿会重写一次，再次审核通过才发送。清空自定义规则后仍检查角色切换和内置规则。固定回复直接使用管理员保存的文字。

审核或重写服务异常、判定无法识别、重写后仍未通过时，本条跳过发送。被拦的草稿不会进入聊天记忆。普通对话通常调用模型两次，发生重写时共四次。误放行和误拦截取决于所选模型的判断能力。

「测试连接」会将表单里的提示词和一条测试消息发到所填模型地址。点击「保存设置」后，后台再次测试连接，成功才保存。所有已授权 QQ 和微信实例从下一条符合回复条件的模型对话开始使用新设置。

控制台仅监听本机，管理员密码和加密密钥保存在忽略版本控制的 `.qq-console` 目录。保留该目录及专属数据库、QQ 登录卷。暂停整套本地环境时在终端用 Ctrl+C 结束管理台，再执行 `docker compose -f .qq-console/compose.json stop`。恢复时执行 `docker compose -f .qq-console/compose.json up -d` 和 `node backend/console.mjs`。
