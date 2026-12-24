# 回声 Linux 服务器部署指南

回声的管理台在服务器上运行，用于配置网页对话智能体、QQ／微信机器人和各渠道共用的知识库。每个 QQ 实例使用独立的 NapCat 容器和登录卷。管理员通过 SSH 转发访问网页。关闭网页或 SSH 窗口后，服务器仍可自动回复。以下命令按 Bash、x86_64 Linux、常规 Docker Engine 和 systemd 编写。

## 1. 首次安装前准备代码和运行环境

新服务器可用下列命令。私有仓库需要先将服务器的 SSH 公钥加入 Gitee 项目的只读部署公钥。

```bash
cd "$HOME"
git clone --branch main git@gitee.com:chienzz/robot.git robot
cd robot
chmod 700 .
```

用同一个 Linux 用户执行安装和运行管理服务。该用户需要 Docker 权限，安装系统服务时需要 sudo 或 root。宿主机需有 Git、curl、flock、Python 3.10+、uv、Docker Engine 与 Compose V2 插件。脚本可自行准备 Node 和 npm。知识库要求 Python 3.12+，由 uv 选择已安装的兼容解释器，或下载项目所需的解释器。Ubuntu 或 Debian 缺少 Python 虚拟环境组件时，脚本会使用 APT 安装与当前 Python 版本匹配的 `venv` 包。

```bash
uname -m
python3 --version && uv --version && docker compose version
```

## 2. 首次部署与后续启动

### 首次部署

在服务器项目根目录使用原部署用户运行：

```bash
bash start.sh --deploy
```

该命令会按以下顺序准备并启动服务。已有环境升级时使用[更新与备份](#6-更新与备份)中的命令。

| 顺序 | 服务或任务 | 完成条件 |
| --- | --- | --- |
| 1 | Docker 和运行环境 | 启用 Docker 自启，检查 Python 和 Compose；优先使用服务器已有的 Node 24.15+（24.x），缺少时从 Node 官方 Docker 镜像准备项目专用运行时。 |
| 2 | NapCat 镜像和程序依赖 | 优先复用指定的 NapCat 镜像，缺少时导入本地归档或下载、校验并导入；安装 Node 和知识库的锁定依赖并构建网页。 |
| 3 | PostgreSQL | 使用带 pgvector 的 PostgreSQL 16 镜像初始化新库，核对数据卷、数据库身份和扩展可用性。 |
| 4 | 数据库迁移 | 读取实际 Alembic 版本，按需备份、切换库名和迁移，在 `echo_console` 中启用 `vector` 扩展并初始化全部应用表，然后检查知识库索引。 |
| 5 | 账号实例 | 首次启动实例列表为空。已有环境按保存的实例清单启动，保留登录卷、名单和授权。 |
| 6 | 管理网页和自动回复 | 安装或更新 `qq-console.service`，设置开机自启并启动，检查网页可访问和所有配置的容器均在运行。 |

脚本会显示失败阶段并以非零状态退出。修复原因后重新运行同一条命令。

**服务器无法访问镜像归档时**，可先把已校验的 `napcat-v4.18.42-amd64.tar` 上传到项目的 `.qq-runtime/` 目录，然后重新启动。部署脚本会校验归档 SHA-256 `85e3fd02b58fd836a0177734b6ff77a896000bcfcf209b3b200d7e8b8452df7c`。[NapCat 镜像归档](https://github.com/XingYunStar/NapCatQQ/releases/tag/v4.18.42)。安装时还需要可用的 npm、Python 软件源和 Docker 镜像仓库。若 Node 需自动准备，服务器需要能获取 `node:24-bookworm-slim`。

### PostgreSQL 镜像准备

部署脚本优先使用本机的 PostgreSQL 镜像，缺少时从 Docker Hub 拉取。服务器无法访问 Docker Hub 时，首次部署可在相同 CPU 架构的联网机器上，用同一提交的干净检出获取并导出镜像：

```bash
IMAGE=$(python3 scripts/setup_console.py --database-image) &&
docker pull "$IMAGE" && docker save -o console-postgres.tar "$IMAGE"
```

将归档传到部署主机后执行 `docker load -i console-postgres.tar`，导入成功后再运行部署命令。该归档只提供数据库镜像，安装程序依赖仍需要可用的 npm 和 Python 软件源。若未预装兼容的 Python，uv 还需要访问 Python 解释器下载源。

### 后续启动与停止

首次部署成功后，Docker 和 systemd 会在开机时恢复常驻服务。日常启动时，在项目根目录运行：

```bash
bash start.sh
```

脚本使用本机镜像先启动数据库，并通过与 `--deploy` 共用的 `npm --prefix backend run db:upgrade` 检查数据库版本和备份。需要切换库名或执行迁移时，会先停止已安装的管理服务。其他数据库连接需要自行关闭。数据库准备成功后，脚本才启动账号容器和管理服务。已就绪的服务和有效的当前版本备份会直接复用。每个数据库只运行一个管理台进程，管理台与网页聊天监听器由该进程共同提供。若日常启动失败，修复后重试。上次部署中断时，修复后重新运行部署命令。

首次安装或版本升级使用 `bash start.sh --deploy`，由部署流程安装依赖、构建和迁移数据库。

确认数据库版本已与当前代码一致、容器正常运行后，可用 `sudo systemctl restart qq-console.service` 单独重启管理台。手动停止时先停止管理台，再按需停止 PostgreSQL 和 QQ 容器。容器卷会保留。

```bash
sudo systemctl stop qq-console.service
docker compose -f .qq-console/compose.json stop
```

### 启用知识库

首次部署和版本升级已安装知识库的锁定依赖，并检查 `echo_console` 中的知识库表和索引。管理台使用 `backend/knowledge/.venv/bin/python` 异步预热一个常驻工作进程，通过私有管道处理请求，并根据并发量扩容。需要通过 API 管理资料时，把 `MYPROJECT_KB_SERVICE_TOKEN` 注入 `qq-console.service` 的部署环境，客户端使用服务令牌和管理员登录会话访问本机管理台端口上的 `/v1/` 接口。

预热失败后，后续知识库请求会重新尝试启动工作进程。遇到持续不可用时，先查看服务日志，再用 `uv run --project backend/knowledge --locked python -m myproject_kb check` 核对知识库环境和索引。`/healthz` 反映管理台 HTTP 服务状态。请另外用已登录的管理员会话验证资料列表、分类和文档预览。停止服务后可用 `pgrep -af '[m]yproject_kb.internal_request'` 检查该服务的工作进程是否已经退出。上传中断后先检查列表，再决定是否重新提交。

## 3. 检查运行状态

脚本通过管理台端口的 `/healthz` 确认 HTTP 服务已启动，再检查管理页面可访问和容器运行状态。也可以在服务器随时查看：

```bash
systemctl is-active qq-console.service
curl -fsS http://127.0.0.1:8888/healthz
docker compose -f .qq-console/compose.json ps
.venv/bin/python -m alembic -c backend/console-db/alembic.ini current
journalctl -u qq-console.service -n 40 --no-pager
```

数据库、账号实例和管理网页默认分别使用本机回环端口 25433、23101–23116 和 8888。若 `.qq-console/settings.json` 中的 `port` 是旧版数字 `8080`，同步代码并重启后，管理台和启动探测会使用 `8888`，无需修改配置文件或重新运行部署。其他有效的自定义端口继续生效，手动探测时请使用对应端口。若已有反向代理指向旧版管理台端口 `8080`，请将上游改为 `8888`。

若旧版已设置 `.qq-runtime/compose.env` 中的 `QQ_ACCOUNT` 和 `bot.local.json`，管理台首次启动时会导入其名单和回复配置，并将授权设为暂停。

## 4. 打开网页，切换和授权 QQ

1. 在自己的电脑上打开终端，将命令中的 `SSH主机别名` 改成已配置的服务器别名或 `用户@服务器地址`，执行 `ssh -N -o ExitOnForwardFailure=yes -L 16881:127.0.0.1:8888 SSH主机别名`。服务器使用自定义端口时，将命令中的 8888 换成实际监听端口。在浏览器打开[服务器管理台](http://127.0.0.1:16881/)，该地址可以与本地开发版同时使用。
2. 首次部署时，在服务器项目目录的交互式终端执行 `node scripts/setup_console_admin.mjs` 预置首位管理员，按[新密码规则](local-console.md#预置首位管理员)设置密码，随后使用邮箱和密码登录网页。服务器只需开放 SSH 入口。
3. 若同一个 QQ 已在原单账号服务运行，先在原主机停用旧服务，保留原登录卷与消息库。若旧账号在另一套多账号后台运行，先暂停该账号回复，再切换登录。保留旧配置和卷。
4. 在「机器人」选择实例，使用对应手机 QQ 扫码并确认。核对 QQ 号后点击「授权此账号回复」。进入「回复名单」，开启指定好友和群。第二个账号使用另一个实例。各账号共用「模型设置」中的固定回复或模型连接。
5. 验收时让已开启的好友私聊一次，在已开启的群里先发普通文字、再真正点选 @ 当前机器人。预期私聊和真正的 @ 各收到一次回复。再检查名单外会话保持安静。后台在线表示管理服务可用，QQ 登录状态在「机器人」中单独查看；登录失效时需重新扫码。

## 5. 添加、暂停和删除实例

在「机器人」选择 QQ 或微信并添加。QQ 使用独立容器，最多 16 个。个人微信可添加 1 个。临时停用可选「暂停自动回复」。删除前核对实例编号与账号。删除 QQ 会清理该实例的容器、登录卷、配置和二维码，删除微信会让连接服务退出登录。账号的回复名单和全局模型设置会保留。删除中断时按「继续删除实例」重试。

## 6. 更新与备份

已有部署须先确认服务器运行 PostgreSQL 16 且提供 pgvector。脚本在迁移备份和库名切换前检查此条件，并保留现有 Compose 配置中的数据库镜像。旧 `postgres:16-alpine` 镜像缺少 `vector` 扩展，下载新镜像也不会替换旧容器。请先备份原库和配置，在单独授权的维护窗口验证备份可恢复到带 pgvector 的 PostgreSQL 16，再安排切换。Alpine 和 Bookworm 使用不同的系统库，切换时请使用经验证的逻辑备份与恢复流程。`vector` 扩展由 Alembic 创建。

- **更新管理台**。记录当前可用提交，在维护窗口执行文末命令。部署脚本会安装依赖、构建网页、运行迁移并重启管理台。浏览器需要重新登录，再按第 4 节核验实际账号收发。
- **备份**。在维护窗口暂停管理台和其他数据库写入方。一份 `echo_console` 逻辑归档涵盖账号、聊天、提醒、渠道状态、知识文档及嵌入、诊断事件元数据和工作流。另行保管 `.qq-console/` 中的部署密钥和配置、数据库角色及外部渠道登录卷。日常归档排除诊断正文及旧版追踪文件 `agent-trace.sqlite3*`。首次切换前可从已确认的旧库 `qq_console` 导出备份。

```bash
DB=$(python3 scripts/setup_console.py --database-name) &&
(umask 077; docker compose -f .qq-console/compose.json exec -T database pg_dump -U postgres -d "$DB" --exclude-table-data=public.body -Fc > "$HOME/admin-$(date +%Y%m%d-%H%M%S).dump")
```

执行更新前备份时，请在 `git pull` 前读取数据库名称。若当前旧提交没有 `--database-name`，确认原库仍叫 `qq_console` 后，将第一行替换为 `DB=qq_console &&`。

```bash
cd "$HOME/robot"
git rev-parse HEAD
git pull --ff-only origin main && bash start.sh --deploy
```

旧版聊天、知识库、请求追踪 SQLite 文件及独立差旅库保留在原位置。本次切换不导入其中的记录。管理台已有的 PostgreSQL 账号和配置继续沿用。

### 自动版本备份

数据库命令在 `.qq-console/backups/managed-<集群标识>-<数据库OID>/` 中保存 PostgreSQL 自定义格式归档。执行迁移前会重新备份源版本（尚无 Alembic 版本时记为 `base`），完整校验后原子替换该版本的归档。迁移完成后，先校验并保存目标版本，再按当前迁移图保留当前版本和最近两个已有有效归档的历史版本。当前版本已就绪且归档有效时，重复运行只校验归档。手工备份、旧版遗留备份以及超出当前迁移图的备份继续保留。

迁移或备份失败时会保留现有归档，待补做的目标备份会在重试时完成。自动归档用于版本恢复，日常业务数据仍需按上文单独备份。归档检验会读取整个归档。自动归档也排除诊断正文数据，保留表结构和事件元数据。

### 恢复演练

在独立的 PostgreSQL 16 与 pgvector 实例中，由有权限的维护人员准备空的目标库和备份所需的角色。以下命令通过维护环境预先配置的 `PGSERVICE` 连接到隔离的恢复目标，使用本地归档文件。

```bash
pg_restore --dbname="service=echo_restore_test" --exit-on-error /path/to/echo_console.dump
PGSERVICE=echo_restore_test psql -X -v ON_ERROR_STOP=1 -c "SELECT version_num FROM alembic_version" \
  -c "SELECT '[1,0]'::vector <=> '[0,1]'::vector"
```

检查账号、聊天、知识库和工作流记录后，再安排正式切换。客户端验证需要与归档配套的部署密钥。

### 数据库名称切换

数据库命令会先为现有 `qq_console` 生成并校验源版本归档，再重命名为 `echo_console`，保留原卷与数据库 OID。已手动改名的部署直接执行同一条更新命令即可。首次安装会初始化 `echo_console`。

若两个名称同时存在、均不存在、原卷丢失或原库仍有连接，部署会报错，管理服务保持停止。核对 Compose 容器、原卷和数据库连接，修复后重新执行 `bash start.sh --deploy`。不要创建空卷替代旧卷。若输出已经完成重命名，重试会核对新名称并继续迁移，无需手动改回。

回退到只识别旧名称的提交时，先停止写入并另存新库与私有目录的备份。若 Alembic 已运行，先确认旧提交兼容当前架构，必要时恢复部署前快照。若架构兼容且旧名称未被占用，可在同一确认过的卷上从 `postgres` 库执行反向重命名，然后从已记录的旧提交部署：

```bash
docker compose -f .qq-console/compose.json exec -T database psql -X -v ON_ERROR_STOP=1 -U postgres -d postgres -c 'ALTER DATABASE echo_console RENAME TO qq_console'
```
