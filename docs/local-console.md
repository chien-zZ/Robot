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
python scripts/setup_console.py --slots 2
docker compose -f .qq-console/compose.json up -d
```

数据库使用独立的 `qq_console`，默认端口 `25433`。新库首次初始化时，等数据库就绪后在项目根目录执行已授权的迁移，再启动管理台。

```powershell
.\.venv\Scripts\python -m alembic -c backend/console-db/alembic.ini upgrade head
node backend/console.mjs
```

打开 [本地管理台](http://127.0.0.1:16880/)。管理员口令在 `.qq-console/admin-password.txt`，浏览器会话有效期八小时。退出管理台会撤销本次会话。进程重启后需重新登录管理台。

## 绑定账号和授权

1. 在「机器人」选中一个实例，用目标手机 QQ 扫描该实例的二维码并确认。页面定时读取当前二维码和在线状态。正部署到其他机器的同一账号可能被新登录挤下线，联调可使用空闲测试账号。
2. 登录后核对页面显示的昵称和 QQ 号，点击「授权此账号回复」。如果同一 QQ 已在另一实例获授权，先暂停原实例，才可转移授权。
3. 在「回复名单」选择机器人，分别查看好友和群聊。可按名称、备注或号码搜索。开关保存后对下一条消息生效；群里只有真正提及当前账号的文字消息会触发回复。
4. 「暂停自动回复」可以随时撤销回复权限，保留登录态和名单。离线时也可暂停之前授权的账号。重新扫码换号后，新账号需要单独授权。
5. 需要更多账号时点击「添加 QQ 实例」。后台在本机专用 Compose 项目中创建独立实例，默认两个，当前上限十六个。每个实例都要单独扫码。
6. 在「机器人」选择实例，点击「删除实例」并核对编号、账号。确认后会停止回复，移除该实例的容器、登录卷、二维码和连接配置。该操作无登录数据备份；如需重新接入，请添加新实例并扫码授权。按账号保存的回复名单仍可使用。遇到中断可在原实例上点击「继续删除实例」。删到零个实例时仍可从本页添加。

首次使用空管理库时，如本机留有原单账号配置和明确的 `QQ_ACCOUNT`，管理台导入该账号的名单、回复模式及已有模型连接配置。导入后的账号初始为暂停。原有单账号程序和管理台有各自的运行环境；正式交接同一个 QQ 时，应先停原程序，再在新实例扫码和授权。

## 模型与本地数据

在「模型设置」选择固定回复或大模型回复。模型模式填写兼容接口的 Base URL、模型名和 API Key。测试按钮只发一条固定测试文字；保存模型设置时会再测试一次，失败则继续使用原配置。成功后所有管理台实例后续的合格消息使用新设置。密钥保存在 PostgreSQL 中，以 AES-256-GCM 加密，页面只显示是否已配置。修改基础地址后需重新填写已配置的密钥。

控制台仅监听本机，管理员密码和加密密钥保存在忽略版本控制的 `.qq-console` 目录。保留该目录及专属数据库、QQ 登录卷。暂停整套本地环境时在终端用 Ctrl+C 结束管理台，再执行 `docker compose -f .qq-console/compose.json stop`。恢复时执行 `docker compose -f .qq-console/compose.json up -d` 和 `node backend/console.mjs`。原有服务器单账号部署仍使用 `compose.qq.yaml`。
