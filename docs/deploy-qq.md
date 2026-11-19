# 从 Gitee 部署个人 QQ 自动回复

本页适用于单账号服务。需要网页管理多个 QQ、扫码授权、配置模型或删除实例，请使用[多账号管理台服务器部署手册](deploy-console.md)。其中也包括已部署单账号用户的切换与回退步骤。

目标环境为 Linux **x86_64 / amd64**。首次测试使用固定回复，服务器只需开放已有的 SSH 入口。准备镜像、构建程序和检查名单期间，本机机器人可以继续运行。到第 4 步再切换账号。

## 1. 在服务器拉取代码

使用同一部署账号执行下面的 Bash 命令。服务器需要 Git、Python 3、curl、Docker Engine 和 Docker Compose 插件，且当前账号能运行 Docker。缺少 Docker 时按系统安装。[Ubuntu 安装指南](https://docs.docker.com/engine/install/ubuntu/) · [Debian 安装指南](https://docs.docker.com/engine/install/debian/)

```bash
uname -m
git --version && python3 --version && curl --version
docker version && docker compose version
```

`uname -m` 应为 `x86_64`。ARM 机器需要对应架构的镜像和摘要。本手册的包专用于 amd64。在使用 systemd 的服务器上，可用 `sudo systemctl enable --now docker` 开启开机自启。

私有仓库需要给服务器授予读取权限。若服务器已有能读取此仓库的 SSH 密钥，直接执行下面的克隆命令。首次使用部署密钥，可在服务器运行以下命令，再将输出的 **公钥** 添加到 Gitee 项目的「管理 → 部署公钥」。本段使用独立文件名，保留服务器上其他 SSH 密钥。

```bash
mkdir -p -m 700 "$HOME/.ssh"
key="$HOME/.ssh/gitee_robot_deploy"
test -f "$key" || ssh-keygen -t ed25519 -f "$key" -C robot-deploy
cat "$key.pub"
export GIT_SSH_COMMAND="ssh -i $key -o IdentitiesOnly=yes"
```

首次安装在自己的主目录克隆到一个新目录：

```bash
cd "$HOME"
git clone --branch main git@gitee.com:chienzz/robot.git robot
cd "$HOME/robot"
chmod 700 .
git rev-parse --short HEAD
python3 scripts/setup_qq.py
```

如果上段使用了专用密钥，克隆后运行 `git config --local core.sshCommand "$GIT_SSH_COMMAND"`，方便以后拉取更新。也可以使用 HTTPS 克隆地址 `https://gitee.com/chienzz/robot.git`。初始化会生成私有配置 `.qq-runtime/compose.env`、OneBot 口令和空名单 `bot.local.json`。后续步骤均在 `$HOME/robot` 执行。

## 2. 取得固定版本镜像

部署使用 NapCat **v4.18.42**。原镜像仓库已下架，本版本从归档取得。把下列命令作为一段执行，只有校验通过才导入：

```bash
pkg=.qq-runtime/napcat-v4.18.42-amd64.tar
url=https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/napcat-docker-v4.18.42-amd64.tar
curl --fail --location --retry 3 --output "$pkg" "$url" &&
  echo "85e3fd02b58fd836a0177734b6ff77a896000bcfcf209b3b200d7e8b8452df7c  $pkg" | sha256sum -c - &&
  docker load -i "$pkg" &&
  docker image inspect mlikiowa/napcat-docker:v4.18.42 --format '{{.Os}}/{{.Architecture}}'
```

预期看到 `OK` 和 `linux/amd64`。服务器访问 GitHub 困难时，可以在本机 PowerShell 进入 `D:\Robot`，运行 `scp .qq-runtime/napcat-v4.18.42-amd64.tar SSH主机别名:robot/.qq-runtime/`。再回到服务器，从上段的 `pkg=...` 和 `echo ... | sha256sum` 两行开始设置路径、校验和导入，跳过下载。[归档发行页](https://github.com/XingYunStar/NapCatQQ/releases/tag/v4.18.42)

## 3. 配好名单，先构建再切换

要沿用本机实测名单，可在本机 `D:\Robot` 执行 `scp bot.local.json SSH主机别名:robot/bot.local.json`。也可在服务器编辑生成的 `bot.local.json`：在 `qq.friends` 填好友 QQ 号，`qq.groups` 填群号，号码均为双引号包围的字符串。首次保持 `reply.mode` 为 `fixed`。新部署的空名单会保持静默。

在服务器填写机器人自己登录用的 QQ 号，与好友 QQ 号区分。以下命令在当前 Bash 会话定义简写 `dc`；重新连接 SSH 后，先回到项目根目录并重新执行函数定义。

```bash
read -rp '机器人自己的 QQ 号：' qq_account
if [[ "$qq_account" =~ ^[1-9][0-9]+$ ]]; then
  sed -i "s/^QQ_ACCOUNT=.*/QQ_ACCOUNT=$qq_account/" .qq-runtime/compose.env
fi
dc() { docker compose --env-file .qq-runtime/compose.env -f compose.qq.yaml "$@"; }
chmod 700 "$HOME/robot"
chmod 644 bot.local.json
dc config -q && dc build bot
docker run --rm --network none --mount "type=bind,source=$PWD/bot.local.json,target=/srv/bot.local.json,readonly" \
  personal-qq-bot node main.mjs --check
```

名单所在的项目目录限制为部署用户访问，文件本身允许容器内的 `node` 用户读取。确认输出的好友数、群数符合预期，回复模式为 `fixed`。构建需要访问 Node 镜像和 npm 仓库。若服务器无法访问，在本机运行 `docker image save -o .qq-runtime/personal-qq-bot.tar personal-qq-bot`，上传 tar 后在服务器执行 `docker load -i 镜像文件路径`，再运行上面的名单检查。

## 4. 切换账号并扫码

1. **本机 PowerShell** 进入 `D:\Robot`，执行 `docker compose --env-file .qq-runtime/compose.env -f compose.qq.yaml stop`。
2. **服务器** 在项目根目录执行 `dc up -d --no-build`。首次登录或登录态失效时需要扫码。
3. **本机另一终端** 执行 `ssh -N -L 16199:127.0.0.1:16099 SSH主机别名`，保持窗口打开。在这台电脑的浏览器访问 [本机转发的管理页](http://127.0.0.1:16199/webui)。本机端口使用 16199，服务器上的管理端口为 16099。
4. 在自己的服务器终端用 `sed -n 's/^WEBUI_TOKEN=//p' .qq-runtime/compose.env` 查看管理口令，输入管理页后，用机器人账号的手机 QQ 扫码并确认。若码过期，在管理页刷新。

## 5. 确认已上线

```bash
dc ps
dc exec -T bot node qq-health.mjs && echo 'QQ 已在线'
dc logs --tail=30 bot
```

`napcat` 应为运行中，`bot` 在下一个健康检查周期内显示 `healthy`。请让名单内好友私聊一次，群成员先发普通文字，再从成员列表真正点选 @ 机器人。预期私聊和点选 @ 各回复一次，普通群消息保持安静。日志会分别出现“QQ 已确认好友私聊自动回复”和“QQ 已确认群聊自动回复”。

两个容器配置了 `restart: unless-stopped`，QQ 登录态和消息去重记录保存在命名卷。每 30 秒检查 QQ 在线状态。若遇到 `unhealthy`，先查看 `dc logs --tail=30 bot`，再通过管理页确认 QQ 是否仍在线；重建容器或更换服务器后，QQ 可能要求重新扫码。NapCat 日志可能包含登录二维码或管理口令，排查时请留在自己的终端。

## 6. 更新、回退与模型配置

- **变更名单或固定回复**：编辑 `bot.local.json` 后执行 `chmod 644 bot.local.json && dc up -d --no-deps --force-recreate bot`，再用 `dc exec -T bot node main.mjs --check` 核对。重建可重新挂载编辑器替换后的文件。
- **更新机器人代码**：先用 `git rev-parse HEAD` 记下当前可用的机器人版本。在 `main` 上执行 `git pull --ff-only && dc build bot && dc up -d --no-deps --no-build bot`。确认健康状态和一次真实回复。涉及 NapCat 或网络配置的更新需另选切换时段。
- **回退机器人版本**：在服务器执行 `git switch --detach 之前记录的机器人提交号`，然后执行 `dc build bot && dc up -d --no-deps --no-build bot`。准备再次升级时用 `git switch main` 返回。此处选择已部署成功的机器人版本，旧岗位匹配项目的提交不含这套服务。
- **首次迁移失败，切回本机**：先在服务器执行 `dc stop`。再回到本机 `D:\Robot` 执行 `docker compose --env-file .qq-runtime/compose.env -f compose.qq.yaml up -d`，按需要重新扫码。命名卷在停止服务后继续保留。
- **启用模型回复**：在服务器根目录用 `(umask 077; touch .env)` 创建私有文件，填入 `LLM_BASE_URL`、`LLM_MODEL`、`LLM_API_KEY`。Base URL 填兼容接口的基础路径（通常以 `/v1` 结尾）。将 `reply.mode` 改为 `model`，执行 `docker compose --env-file .env --env-file .qq-runtime/compose.env -f compose.qq.yaml up -d --no-deps --force-recreate bot`。今后重建模型服务时沿用这两个环境文件。首次部署验收可全程使用固定回复。
