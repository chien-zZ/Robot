# 个人微信扫码部署与验收

准备一个手机微信测试号、一位好友和一个双方都在的普通微信群。在有本版代码、Docker Compose 2.24+、Python 3 的机器上打开项目根目录。微信服务使用固定版本 Agent WeChat 2.8.0。

## 接入现有管理后台

在部署管理后台的机器上，从项目根目录运行 `python scripts/setup_wechat.py --console`（Linux 用 `python3`），并使用本版管理后台。
打开「机器人 → 个人微信」，点击「获取微信二维码」。页面会显示正在取码、待扫码、待手机确认或失败原因；失败后点击「重试获取二维码」。
登录后核对实际微信账号，点击「授权此账号回复」。在「回复名单」选个人微信，分别打开好友和群的开关。群里仅明确点选 @ 当前账号的文字会触发回复。
「模型设置」里的固定文字、模型和连接配置供已授权的 QQ 和微信共用。保存后对下一条符合条件的消息生效；暂停授权也会在发送前再次检查。

接管时，微信容器转为本机接口，端口 16174 仅绑定回环地址。回复由管理后台处理，新账号初始暂停，按实际微信账号单独保存名单。
独立版名单保留在原文件中。切回独立版前先暂停微信授权，备份并移出 `.wechat-runtime/console.env`，再按下面的独立部署流程重建微信容器。保留登录卷。

### Windows 上容器无法取码

本机曾出现 Docker 健康、取码却返回 `login_failed` 的情况。Windows x64 / ARM64 可运行
`python scripts/setup_wechat.py --console --windows-native`，重启管理后台，再打开「个人微信」获取二维码。
脚本校验发布文件的 SHA-256，启动只监听 `127.0.0.1:16175` 的 Windows 服务。后台下次启动时也会启动该服务。
部署和后台启动共用 `.wechat-runtime/windows/data/runtime` 存放该实例的锁和临时文件。
如果旧版在手机确认后报 `profile_identity_unavailable`，请用本节末尾的 `daemon stop` 停止微信服务，再用本版部署命令启动。
服务会用原账号资料恢复未完成的绑定。先在后台检查账号是否在线，仍待登录时再取码。
它有独立的登录资料，首次需要重新扫码。原 Docker 登录卷会保留。如果旧实例已开启回复，切换前请在后台暂停，再确认接入的微信账号。
回退时暂停回复，将 `.wechat-runtime/windows/console.env` 改名保留，重启管理后台并恢复原微信容器。
可用 `.wechat-runtime/windows/wx.exe --data-dir .wechat-runtime/windows/data --listen 127.0.0.1:16175 daemon stop` 停止原生服务。

## 独立部署

Windows 用 `python`，Linux 可用 `python3`。初始化会启动本机微信服务、创建独立的 robot 账号配置，并为机器人签发限该账号读消息和发送的本地密钥。已有名单和登录卷会保留。

```sh
python scripts/setup_wechat.py
docker compose -f compose.wechat.yaml build wechat-bot
docker compose -f compose.wechat.yaml exec wechat-hub wx --account robot auth login
```

用**机器人账号的手机微信**打开「扫一扫」，扫描终端二维码并在手机上确认。重新登录时若恢复已有会话，终端可能直接提示登录成功。用下列命令看登录状态，确认 `authenticated` 为 true、`connection` 为 online。

```sh
docker compose -f compose.wechat.yaml exec wechat-hub wx --json --account robot auth status
```

服务接口只监听容器内的回环地址，机器人与它共享网络。账号资料保存在 `hub-home` 卷，消息去重和读取进度保存在 `wechat-state` 卷。机器人访问密钥在私有的 `.wechat-runtime/agent.env` 中。[Agent WeChat 登录说明](https://thisnick.github.io/agent-wechat/setup/connect/)

## 选择可回复的好友和群

在同一目录执行。采集模式只输出会话信息，等终端提示「微信已连接」后再发送测试消息。

```sh
docker compose -f compose.wechat.yaml stop wechat-bot
docker compose -f compose.wechat.yaml run --rm wechat-bot node main.mjs wechat --ids
```

1. 让另一位好友私聊机器人发一条文字，复制 `kind: friend` 那一行 JSON 的 `chat` 值。
2. 再让这位好友在测试群发一条普通文字，复制 `kind: group` 那一行的 `chat` 值。按 Ctrl+C 结束采集。
3. 编辑 `.wechat-runtime/bot.local.json`，把好友 ID 放进 `wechat.friends`，群 ID 放进 `wechat.groups`，均保留双引号。首次验收保持 `reply.mode` 为 `fixed`。从旧部署切换时请重新采集，核对名单后再启用回复。
4. 执行下面三条命令。第一条应显示预期好友数、群数和回复模式。第三条跟随日志，按 Ctrl+C 可退出日志视图。

```sh
docker compose -f compose.wechat.yaml run --rm wechat-bot node main.mjs --check
docker compose -f compose.wechat.yaml up -d --force-recreate --no-deps wechat-bot
docker compose -f compose.wechat.yaml logs --tail=20 -f wechat-bot
```

## 在手机上验收

| 测试好友的操作 | 默认固定回复下的预期结果 |
| --- | --- |
| 私聊机器人发送「私聊测试」 | 在该私聊收到一次「收到你的消息了。」 |
| 在名单内群输入 @，从成员列表点选机器人，再发「群测试」 | 在原群收到一次相同回复 |
| 在同一群手打机器人的昵称和 @ 符号、点选其他人、@所有人或发普通文字 | 保持静默 |
| 名单外好友私聊或名单外群点选 @机器人 | 保持静默 |

只有提及信息明确且点名当前账号的群文字才触发。日志中的 `queued` 表示本机微信服务已受理，以手机端看到的实际回复为准。[群提及字段](https://thisnick.github.io/agent-wechat/use/groups/#receive-mentions)

## 状态、重连和回退

- `docker compose -f compose.wechat.yaml ps` 显示两个服务。hub 健康表示本机接口可用。机器人健康还需要账号在线且能读取事件。掉线后重新运行登录命令，程序会自动继续读取。
- 如果在二维码出现前就返回 `login_failed`，可用 `docker compose -f compose.wechat.yaml exec wechat-hub wx --account robot auth login --strategy qr` 单独测试取码。记录版本、错误码、失败发生在出码前还是手机确认后。该错误码可能覆盖多种原因。
- 修改名单或回复后，重新执行配置检查及上述重建机器人命令。只暂停回复用 `docker compose -f compose.wechat.yaml stop wechat-bot`。整套停用用 `docker compose -f compose.wechat.yaml stop`，恢复用 `docker compose -f compose.wechat.yaml up -d`。
- 迁移前请保留原部署版本和私有配置。切回旧版本时先停止此微信项目，再用原版本和原凭据启动。请保留命名卷与 `.wechat-runtime` 以便恢复。
