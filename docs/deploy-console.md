# 多账号 QQ 管理台部署到 Linux 服务器

管理台在服务器上运行，每个 QQ 使用独立的 NapCat 容器和登录卷。管理员通过 SSH 转发访问网页。关闭网页或 SSH 窗口后，服务器仍可自动回复。以下命令按 Bash、x86_64 Linux、常规 Docker Engine 和 systemd 编写。

## 1. 拉取代码，准备运行环境

已有单账号版的服务器，使用原部署账号进入原目录，执行下面三行。先保留旧容器运行，准备完新后台再切换账号。

```bash
cd "$HOME/robot"
git pull --ff-only origin main
git rev-parse --short HEAD
```

新服务器可用下列命令。如果仓库是私有的，先按[单账号手册第 1 节](deploy-qq.md#1-在服务器拉取代码)配置 Gitee 只读部署公钥。

```bash
cd "$HOME"
git clone --branch main git@gitee.com:chienzz/robot.git robot
cd robot
chmod 700 .
```

用同一个 Linux 用户执行安装、创建实例和运行管理服务。该用户需要 Docker 权限，安装系统服务时需要 sudo。准备 Git、curl、Python 3.10+（含 venv 和 pip）、Node.js 24.15 或更高的 24.x 版本、npm 以及 Docker Compose V2。安装依赖时服务器需要能访问 npm、Python 软件源和 PostgreSQL 镜像仓库。先运行以下检查。

```bash
uname -m
node -v && npm -v && python3 --version
docker info --format '{{.ServerVersion}}' && docker compose version
```

## 2. 校验镜像并安装管理台

已部署过单账号版的机器可复用 NapCat 镜像。检查本机是否有 `mlikiowa/napcat-docker:v4.18.42`；准备脚本也会核对镜像 ID。缺少镜像时在项目目录执行下列命令，或先用 scp 上传同名归档，再执行校验和导入。

```bash
mkdir -p -m 700 .qq-runtime
pkg=.qq-runtime/napcat-v4.18.42-amd64.tar
url=https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/napcat-docker-v4.18.42-amd64.tar
curl --fail --location --retry 3 --output "$pkg" "$url" &&
  echo "85e3fd02b58fd836a0177734b6ff77a896000bcfcf209b3b200d7e8b8452df7c  $pkg" | sha256sum -c - &&
  docker load -i "$pkg"
```

在项目根目录运行下面的脚本。它安装依赖、构建网页、创建专用 PostgreSQL 库 `qq_console` 并执行 Alembic 迁移，首次默认建两个待扫码实例。重复运行沿用现有实例和管理员口令，包括已经删到零个实例的情况。每台主机部署一套管理台；默认回环端口为网页 16880、数据库 25433、实例 23101–23116。

```bash
bash scripts/prepare_console.sh
docker compose -f .qq-console/compose.json ps
.venv/bin/python -m alembic -c backend/console-db/alembic.ini current
```

首次安装迁移版本应显示 `0001_console (head)`。如旧版已设置 `.qq-runtime/compose.env` 中的 `QQ_ACCOUNT` 和 `bot.local.json`，新后台首次启动时导入该账号名单与回复配置。授权初始为暂停。其他账号单独授权、单独配置名单。

## 3. 安装后台服务，随服务器启动

继续在项目根目录执行。系统服务使用当前部署用户、当前项目路径和实际 Node 可执行文件。Docker 负责重启数据库及各 QQ 容器，systemd 负责在开机或管理台退出后启动网页和自动回复进程。

```bash
node_bin="$(command -v node)"
sudo tee /etc/systemd/system/qq-console.service >/dev/null <<UNIT
[Unit]
Description=QQ multi-account console
Requires=docker.service
After=docker.service network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User=$(id -un)
WorkingDirectory=$PWD
ExecStart="$node_bin" "$PWD/backend/console.mjs"
Environment="PATH=$(dirname "$node_bin"):/usr/local/bin:/usr/bin:/bin"
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=multi-user.target
UNIT
sudo systemctl daemon-reload
sudo systemctl enable --now docker.service qq-console.service
systemctl is-active qq-console.service
curl -fsS --retry 10 --retry-connrefused --retry-delay 1 -o /dev/null http://127.0.0.1:16880/
```

如输出 `failed` 或网页访问失败，在服务器查看 `journalctl -u qq-console.service -n 40 --no-pager`，并检查 Compose 容器状态。使用 nvm 更换 Node 安装路径时，要重新生成上面的服务文件、执行 daemon-reload 并重启服务。

## 4. 打开网页，切换和授权 QQ

1. 在自己的电脑上打开终端，将命令中的 `SSH主机别名` 改成已配置的服务器别名或 `用户@服务器地址`，执行 `ssh -N -o ExitOnForwardFailure=yes -L 16881:127.0.0.1:16880 SSH主机别名`。在浏览器打开[服务器管理台](http://127.0.0.1:16881/)。本地开发版使用 16880，可以同时打开。
2. 在自己的服务器终端执行 `cat .qq-console/admin-password.txt` 读取管理员口令，登录网页。服务器只需开放 SSH 入口。
3. 若同一个 QQ 已在原单账号服务运行，在原主机项目目录执行 `docker compose --env-file .qq-runtime/compose.env -f compose.qq.yaml stop`。若旧账号在另一套多账号后台运行，先暂停该账号回复，再切换登录。保留旧配置和卷。
4. 在「机器人」选择实例，使用对应手机 QQ 扫码并确认。核对 QQ 号后点击「授权此账号回复」。进入「回复名单」，开启指定好友和群。第二个账号使用另一个实例。各账号共用「模型设置」中的固定回复或模型连接。
5. 验收时让已开启的好友私聊一次，在已开启的群里先发普通文字、再真正点选 @ 当前机器人。预期私聊和真正的 @ 各收到一次回复。再检查名单外会话保持安静。后台在线表示管理服务可用，QQ 登录状态在「机器人」中单独查看；登录失效时需重新扫码。

## 5. 添加、暂停和删除实例

「添加 QQ 实例」会启动独立容器，当前最多同时管理 16 个。临时停用可选「暂停自动回复」。永久移除时选中目标，点击「删除实例」，核对实例编号与账号后确认。删除将撤销该实例授权，并清除本机容器、登录卷、配置和二维码。账号的回复名单和全局模型设置会保留。删除中断时按「继续删除实例」重试。重新接入需要添加新实例并重新扫码授权。

## 6. 更新、备份与退回单账号

- **更新管理台**。先记录 `git rev-parse HEAD`，安排短暂停机窗口，执行下列命令。停机期间自动回复会暂停。准备脚本成功后再启动服务，并按第 4 节核验。
- **备份**。更新前保留数据库、整个私有目录 `.qq-console/` 和在用的 QQ 登录卷。数据库含名单、授权、加密后的模型设置，私有目录含解密所需的密钥、管理员口令和去重记录。维护窗口中可用 `(umask 077; docker compose -f .qq-console/compose.json exec -T database pg_dump -U postgres -d qq_console -Fc > "$HOME/qq-console-$(date +%Y%m%d-%H%M%S).dump")` 导出数据库。登录卷和私有目录可在停止写入后做磁盘快照；备份应放在受限位置。
- **切回原单账号服务**。先执行 `sudo systemctl disable --now qq-console.service`，再执行 `docker compose -f .qq-console/compose.json stop`。在原单账号部署目录执行 `docker compose --env-file .qq-runtime/compose.env -f compose.qq.yaml up -d`；原服务使用模型时沿用之前的环境文件参数。按需重新扫码，并依照[单账号验收步骤](deploy-qq.md#5-确认已上线)核对收发。该切换保留多账号数据。

```bash
cd "$HOME/robot"
git rev-parse HEAD
git pull --ff-only origin main &&
  sudo systemctl stop qq-console.service &&
  bash scripts/prepare_console.sh &&
  sudo systemctl start qq-console.service
systemctl is-active qq-console.service
```
