# 个人微信和 QQ 自动回复

首版处理文字消息。名单内好友私聊会收到回复。名单内群聊只有在消息的提及成员列表包含当前账号时才会触发。名单为空时保持静默。

多个个人 QQ 在同一后台扫码、授权、设置回复名单和模型、添加及删除实例，见 [多账号管理台服务器部署手册](docs/deploy-console.md)。已有单账号服务也可按手册切换。

继续使用原单账号服务，见 [QQ 单账号服务器部署手册](docs/deploy-qq.md)。

本地多账号开发使用[机器人管理台](docs/local-console.md)，可在同一后台扫码登录多个 QQ，独立授权好友与群回复并管理模型连接。

## 连接账号

在 PowerShell 7 中打开 `D:\Robot\backend`。需要 Node.js 24.10 或更新版本。新环境先运行 `npm ci` 安装锁定的依赖。

- **QQ**　在本机 NapCat 登录个人 QQ，在网络配置中启用 **WebSocket 服务器（正向）**，地址填 `127.0.0.1`，端口填 `3001`，消息格式选 `Array`，自行设置 OneBot Token。在当前终端运行 `$env:QQ_TOKEN = Read-Host 'OneBot Token' -MaskInput`。自定义端口用 `QQ_WS_PORT` 指定。[NapCat 连接指南](https://napneko.github.io/NapCatQQ-Desktop/docs/connections/)
- **微信**　需要支持个人微信和逐条消息提及成员列表的 Wechaty Puppet Service。连接服务能处理账号消息，选用你信任的提供方。向提供方取得兼容该服务的令牌，在当前终端运行 `$env:WECHATY_PUPPET_SERVICE_TOKEN = Read-Host '微信连接令牌' -MaskInput`。自建网关可按服务说明设置 `WECHATY_PUPPET_SERVICE_ENDPOINT`（主机:端口）。按终端提示扫码登录。服务可能收费；仅有桌面微信登录状态不足以建立这条连接。[Wechaty 个人号服务说明](https://wechaty.js.org/docs/puppet-services/tokens/)

## 填写好友和群

1. 在 `D:\Robot\backend` 运行 `npm start -- qq --ids` 或 `npm start -- wechat --ids`。让目标好友发一条文字，在目标群也发一条文字。终端会给出平台、会话类型和 ID，此模式只识别会话。用 Ctrl+C 结束。
2. 编辑根目录的 `bot.local.json`。新安装时先复制一份 `bot.example.json` 并命名为 `bot.local.json`。将好友 ID 放进对应平台的 `friends`，群 ID 放进 `groups`。所有 ID 均加双引号，例如 `"qq": { "friends": ["123456"], "groups": ["654321"] }`。本地名单已加入 Git 忽略。
3. 默认回复“收到你的消息了。”，可修改 `reply.text`。需要 AI 回复时将 `reply.mode` 改成 `model`。程序读取根目录已有的 `LLM_BASE_URL`、`LLM_MODEL` 和可选的 `LLM_API_KEY`。模型模式将触发回复的本条文字发送给配置的模型服务。
4. 运行 `npm start -- --check` 查看名单数量和模式。运行 `npm start -- both` 同时接入两个账号，也可用 `npm start -- qq` 或 `npm start -- wechat` 单独启动。修改名单后重新启动。

## 验收与运行记录

分别从名单内外好友发消息，在名单内群里发送普通文字、手打“@昵称”、@其他人、@全体、真正点选 @当前账号。预期仅名单内好友私聊和最后一种群消息收到一条回复。

本地去重库位于 `.bot-state/messages.sqlite3`，记录账号、会话和消息标识。已处理的重复事件跨重启跳过。发送结果不明时保留记录，可能少发一条。默认固定回复可先用于确认收发。

开发测试在 `backend` 运行 `npm test`。完整后端验证运行 `..\.venv\Scripts\python -m pytest`。测试使用本机模拟的个人号服务和模型接口。
