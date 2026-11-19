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

用同一个 Linux 用户执行安装和运行管理服务。该用户需要 Docker 权限，安装系统服务时需要 sudo 或 root。宿主机需有 Git、curl、flock、Python 3.10+、Docker Engine 与 Compose V2 插件。脚本可自行准备 Node 和 npm。Ubuntu 或 Debian 缺少 Python 虚拟环境组件时，脚本会使用 APT 安装与当前 Python 版本匹配的 `venv` 包。

```bash
uname -m
python3 --version && docker compose version
```

## 2. 用一个命令启动或更新

在服务器项目根目录使用原部署用户运行：

```bash
bash start.sh
```

**如果服务器刚拉过上一版**，在项目目录用 `git pull --ff-only origin main && bash start.sh` 即可拉取带入口的版本并启动。脚本会按以下顺序工作：

| 顺序 | 服务或任务 | 完成条件 |
| --- | --- | --- |
| 1 | Docker 和运行环境 | 启用 Docker 自启，检查 Python 和 Compose；优先使用服务器已有的 Node 24.15+（24.x），缺少时从 Node 官方 Docker 镜像准备项目专用运行时。 |
| 2 | NapCat 镜像和程序依赖 | 优先复用指定的 NapCat 镜像，缺少时导入本地归档或下载、校验并导入；安装依赖并构建网页。 |
| 3 | PostgreSQL | 启动专用数据库容器，等待 TCP 就绪。 |
| 4 | 一次性数据库迁移 | 对 `qq_console` 执行 Alembic `upgrade head`，打印当前版本。迁移成功后继续启动。 |
| 5 | NapCat 账号实例 | 首次创建两个待扫码实例；已有环境按保存的实例清单启动，保留已删除状态、登录卷、名单和授权。 |
| 6 | 管理网页和自动回复 | 安装或更新 `qq-console.service`，设置开机自启并启动，检查网页可访问和所有配置的容器均在运行。 |

迁移、构建与依赖安装只在运行部署命令时执行。服务器重启后 Docker 和 systemd 会恢复常驻服务。再次部署会短暂停止原管理进程，浏览器需要重新登录。脚本会显示失败阶段并以非零状态退出；修复原因后重新运行同一条命令。

**服务器无法访问镜像归档时**，可先把已校验的 `napcat-v4.18.42-amd64.tar` 上传到项目的 `.qq-runtime/` 目录，然后重新启动。校验值、归档来源和传输方式见[单账号手册的镜像章节](deploy-qq.md#2-取得固定版本镜像)。安装时还需要可用的 npm、Python 软件源和 Docker 镜像仓库。若 Node 需自动准备，服务器需要能获取 `node:24-bookworm-slim`。

## 3. 检查运行状态

脚本以「数据库迁移完成」结束表示容器与管理网页已就绪。也可以在服务器随时查看：

```bash
systemctl is-active qq-console.service
docker compose -f .qq-console/compose.json ps
.venv/bin/python -m alembic -c backend/console-db/alembic.ini current
journalctl -u qq-console.service -n 40 --no-pager
```

数据库、账号实例和管理网页分别使用本机回环端口 25433、23101–23116 和 16880。若旧版已设置 `.qq-runtime/compose.env` 中的 `QQ_ACCOUNT` 和 `bot.local.json`，管理台首次启动时会导入其名单和回复配置，并将授权设为暂停。

## 4. 打开网页，切换和授权 QQ

1. 在自己的电脑上打开终端，将命令中的 `SSH主机别名` 改成已配置的服务器别名或 `用户@服务器地址`，执行 `ssh -N -o ExitOnForwardFailure=yes -L 16881:127.0.0.1:16880 SSH主机别名`。在浏览器打开[服务器管理台](http://127.0.0.1:16881/)。本地开发版使用 16880，可以同时打开。
2. 在自己的服务器终端执行 `cat .qq-console/admin-password.txt` 读取管理员口令，登录网页。服务器只需开放 SSH 入口。
3. 若同一个 QQ 已在原单账号服务运行，在原主机项目目录执行 `docker compose --env-file .qq-runtime/compose.env -f compose.qq.yaml stop`。若旧账号在另一套多账号后台运行，先暂停该账号回复，再切换登录。保留旧配置和卷。
4. 在「机器人」选择实例，使用对应手机 QQ 扫码并确认。核对 QQ 号后点击「授权此账号回复」。进入「回复名单」，开启指定好友和群。第二个账号使用另一个实例。各账号共用「模型设置」中的固定回复或模型连接。
5. 验收时让已开启的好友私聊一次，在已开启的群里先发普通文字、再真正点选 @ 当前机器人。预期私聊和真正的 @ 各收到一次回复。再检查名单外会话保持安静。后台在线表示管理服务可用，QQ 登录状态在「机器人」中单独查看；登录失效时需重新扫码。

## 5. 添加、暂停和删除实例

「添加 QQ 实例」会启动独立容器，当前最多同时管理 16 个。临时停用可选「暂停自动回复」。永久移除时选中目标，点击「删除实例」，核对实例编号与账号后确认。删除将撤销该实例授权，并清除本机容器、登录卷、配置和二维码。账号的回复名单和全局模型设置会保留。删除中断时按「继续删除实例」重试。重新接入需要添加新实例并重新扫码授权。

## 6. 更新、备份与退回单账号

- **更新管理台**。记录当前可用提交，在维护窗口执行文末命令，再按第 4 节核验实际账号收发。
- **备份**。更新前保留数据库、整个私有目录 `.qq-console/` 和在用的 QQ 登录卷。数据库含名单、授权、加密后的模型设置，私有目录含解密所需的密钥、管理员口令和去重记录。维护窗口中可用 `(umask 077; docker compose -f .qq-console/compose.json exec -T database pg_dump -U postgres -d qq_console -Fc > "$HOME/qq-console-$(date +%Y%m%d-%H%M%S).dump")` 导出数据库。登录卷和私有目录可在停止写入后做磁盘快照；备份应放在受限位置。
- **切回原单账号服务**。先执行 `sudo systemctl disable --now qq-console.service`，再执行 `docker compose -f .qq-console/compose.json stop`。在原单账号部署目录执行 `docker compose --env-file .qq-runtime/compose.env -f compose.qq.yaml up -d`；原服务使用模型时沿用之前的环境文件参数。按需重新扫码，并依照[单账号验收步骤](deploy-qq.md#5-确认已上线)核对收发。该切换保留多账号数据。

```bash
cd "$HOME/robot"
git rev-parse HEAD
git pull --ff-only origin main && bash start.sh
```
