# 回声 Linux 服务器部署指南

服务器以一个 systemd 服务提供管理台和网页聊天。唯一需要的常驻基础设施服务是带 pgvector 的 PostgreSQL 16。以下命令适用于 Bash、x86_64 Linux、Docker Engine 和 systemd。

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

全新部署在项目根目录执行以下命令。`--initialize` 明确允许创建数据库卷。已有部署请先阅读[更新与备份](#6-更新与备份)，不要使用该参数。

```bash
bash start.sh --deploy --initialize
```

该命令会按以下顺序准备并启动服务。已有环境升级时使用[更新与备份](#6-更新与备份)中的命令。

| 顺序 | 服务或任务 | 完成条件 |
| --- | --- | --- |
| 1 | Docker 和运行环境 | 启用 Docker 自启，检查 Python 和 Compose；优先使用服务器已有的 Node 24.15+（24.x），缺少时从 Node 官方 Docker 镜像准备项目专用运行时。 |
| 2 | 程序依赖 | 安装 Node 和知识库的锁定依赖并构建网页。 |
| 3 | PostgreSQL | 使用带 pgvector 的 PostgreSQL 16 镜像初始化新库，核对数据卷、数据库身份和扩展可用性。 |
| 4 | 数据库迁移 | 读取实际 Alembic 版本，按需备份、切换库名和迁移，在 `echo_console` 中启用 `vector` 扩展并初始化全部应用表，然后检查知识库索引。 |
| 5 | 网页服务 | 安装并启动 `echo-console.service`，设置开机自启，检查两个网页和数据库。 |

失败时脚本会显示失败阶段并退出。修复原因后可重试。若需自动准备 Node，服务器需要能获取 `node:24-bookworm-slim`。

### 前端部署的资源限制与维护窗口

首次部署和更新都在服务器上执行构建。请为依赖安装和编译预留更长的停机时间，尤其是在 2 核、2 GiB 主机上。
准备好 Node 后，脚本以部署用户执行 `npm --prefix frontend config get cache`，保留 npm 配置引用的环境变量。
脚本分别检查项目根目录、`frontend`、`frontend/node_modules`、`frontend/dist`、npm 缓存目录及其 `_cacache` 子目录所在的磁盘。
尚未创建的目录按最近的现有上级目录判断。多个分区指向同一块磁盘时只计一次。

部署主机需满足以下条件。

- 普通部署用户需有权通过 sudo 执行 `/usr/bin/systemd-run`，仅有 `sudo systemctl` 权限可能不够。
  主机还需提供 `/usr/bin/setpriv`（util-linux）、`/usr/bin/python3`，并允许同一用户通过 `/proc` 读取部署进程的管道。
- 主机使用 cgroup v2，挂载点为 `/sys/fs/cgroup`，支持 CPU、内存及块设备带宽控制。需提供 `realpath`、`findmnt`、`lsblk` 和 `/dev/block/` 设备链接。
- `lsblk` 需支持 JSON 输出，且存储的每条依赖分支都能追溯至磁盘。即使已识别部分磁盘，仍有无法解析的分支时预检也会失败。请逐个核对上述目录的挂载位置。

普通用户按前面的 sudo 提示完成认证后，预检、安装和构建均用 `sudo -n /usr/bin/systemd-run --scope --no-ask-password` 复用已有授权。
这三次创建作用域均不弹出密码或 Polkit 提示。每次先由系统的 `setpriv` 恢复部署用户和用户组，再通过匿名管道恢复环境并执行项目脚本。
环境变量值不会写入命令参数或临时文件。原本以 root 部署的环境直接创建作用域，无需 sudo。普通用户请勿改用 `sudo bash start.sh`，以免改变文件所有权。

预检会在临时作用域内读取内核实际值。失败时不会新建 `deploy.pending` 或停止原服务。请按报错核实授权、设备号和控制器支持后重试。
若 sudo 提示需要密码，请在同一终端执行 `sudo -v` 刷新授权后重试。若仍被拒绝，请联系管理员核实命令权限和授权有效期。
成功后才标记部署中、停止旧服务并替换依赖。以下两个命令各自在独立的临时作用域内运行，保留原用户、工作目录、Node 路径和 npm 配置。

1. `npm --prefix frontend ci --include=dev`
2. `npm --prefix frontend run build`

每个阶段及其子进程合计使用最多 0.75 核 CPU，设置 `GOMAXPROCS=1`。内存达到 768 MiB 时开始回收和节流，硬上限为 1 GiB。
内核提供 `memory.swap.max` 时禁用该作用域的交换，否则打印提示。每块磁盘的读写带宽分别限制为 20 MB/s 和 10 MB/s，允许短时突发。
后端安装、迁移、常驻服务和本地开发不受这些限制。日常启动无需执行预检。

在另一个终端查看当前阶段输出的作用域名，替换下方示例。作用域随任务结束而消失，需在安装或构建期间查看。

```bash
scope=echo-frontend-1234-5678.scope
group=$(systemctl show "$scope" -p ControlGroup --value) &&
  [[ $group == */"$scope" ]] &&
  for key in cpu.max memory.high memory.max memory.swap.max memory.events io.max; do
    file="/sys/fs/cgroup$group/$key"
    if [[ -r $file ]]; then printf '%s\n' "$key"; cat "$file"; fi
  done
```

核对 `cpu.max` 两数之比为 0.75，内存高水位和上限分别为 `805306368` 和 `1073741824` 字节。
在 `io.max` 中逐个核对日志中的设备号，每行应有 `rbps=20000000` 和 `wbps=10000000`。
`memory.events` 的 `high` 记录内存节流情况，`oom_kill` 增长表示发生了内存不足终止进程的情况。

停服后若 sudo 授权过期、安装或构建失败，脚本会保留配置目录下的 `deploy.pending`，不会自动重试、执行迁移或重启服务。
请查看失败阶段、npm 报错和 `journalctl -k` 中的内存记录。修复后用原用户、原配置目录重跑部署命令。
若全新安装在创建数据库卷前失败，确认仍是空环境后再带 `--initialize`。已有部署只运行 `bash start.sh --deploy`。
不要手动删除标记或直接启动依赖尚未更新完整的服务。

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

脚本使用本机镜像先启动数据库，并通过与 `--deploy` 共用的 `npm --prefix backend run db:upgrade` 检查数据库版本和备份。需要切换库名或执行迁移时，会先停止已安装的管理服务。其他数据库连接需要自行关闭。数据库准备成功后，脚本才启动网页服务。已就绪的服务和有效的当前版本备份会直接复用。每个数据库只运行一个管理台进程，管理台与网页聊天监听器由该进程共同提供。若日常启动失败，修复后重试。上次部署中断时，修复后重新运行部署命令。

版本升级使用 `bash start.sh --deploy`，由部署流程安装依赖、构建和迁移数据库。

确认数据库版本已与当前代码一致、容器正常运行后，可用 `sudo systemctl restart echo-console.service` 单独重启管理台。手动停止时先停止管理台，再按需停止 数据库容器。容器卷会保留。

```bash
sudo systemctl stop echo-console.service
docker compose -f "${ECHO_CONSOLE_DIR:-.echo-console}/compose.json" stop database
```

### 启用知识库

首次部署和版本升级已安装知识库的锁定依赖，并检查 `echo_console` 中的知识库表和索引。管理台使用 `backend/knowledge/.venv/bin/python` 异步预热一个常驻工作进程，通过私有管道处理请求，并根据并发量扩容。需要通过 API 管理资料时，把 `MYPROJECT_KB_SERVICE_TOKEN` 注入 `echo-console.service` 的部署环境，客户端使用服务令牌和管理员登录会话访问本机管理台端口上的 `/v1/` 接口。

预热失败后，后续知识库请求会重新尝试启动工作进程。遇到持续不可用时，先查看服务日志，再用 `uv run --project backend/knowledge --locked python -m myproject_kb check` 核对知识库环境和索引。`/healthz` 反映管理台 HTTP 服务状态。请另外用已登录的管理员会话验证资料列表、分类和文档预览。停止服务后可用 `pgrep -af '[m]yproject_kb.internal_request'` 检查该服务的工作进程是否已经退出。上传中断后先检查列表，再决定是否重新提交。

## 3. 检查运行状态

脚本通过两个网页端口的 `/healthz` 确认 HTTP 服务已启动，再检查管理页面可访问和容器运行状态。也可以在服务器随时查看：

```bash
systemctl is-active echo-console.service
curl -fsS http://127.0.0.1:8888/healthz
curl -fsS http://127.0.0.1:9090/healthz
docker compose -f "${ECHO_CONSOLE_DIR:-.echo-console}/compose.json" ps
.venv/bin/python -m alembic -c backend/console-db/alembic.ini current
journalctl -u echo-console.service -n 40 --no-pager
```

数据库、管理台和网页聊天默认分别使用本机回环端口 25433、8888 和 9090。若 `.echo-console/settings.json` 中的 `port` 是旧版数字 `8080`，同步代码并重启后，管理台和启动探测会使用 `8888`，无需修改配置文件或重新运行部署。其他有效的自定义端口继续生效，手动探测时请使用对应端口。若已有反向代理指向旧版管理台端口 `8080`，请将上游改为 `8888`。

## 4. 登录与验收

1. 在服务器项目目录的交互式终端运行部署完成时提示的 `node scripts/setup_console_admin.mjs`，按[密码规则](local-console.md#预置首位管理员)预置首位管理员。若使用项目专用 Node，请使用部署输出中的完整可执行文件路径。
2. 在本机运行 `ssh -N -o ExitOnForwardFailure=yes -L 8888:127.0.0.1:8888 -L 9090:127.0.0.1:9090 用户@服务器地址`。自定义端口时替换对应数值。
3. 登录[管理台](http://127.0.0.1:8888/)，保存可用的模型候选并选择「大模型回复」或「知识库问答」。初始状态下模型尚未启用，网页问答返回 HTTP 503。
4. 在[网页聊天](http://127.0.0.1:9090/)登录并提问，检查进度、答复、追问和刷新后的历史。在知识库上传一份可共享的测试资料，查询并核对引用。

## 5. 存储选择

默认配置目录为项目根目录下的 `.echo-console`。已有安装若使用其他位置，请在运行部署、日常启动、管理员预置、知识库及诊断命令前执行 `export ECHO_CONSOLE_DIR=/原配置目录的绝对路径`。安装脚本会把所选目录写入 systemd 服务配置。保护目录权限并单独备份，禁止提交到版本库。

日常启动和部署会核对 `echo-console.service` 的工作目录和 `ECHO_CONSOLE_DIR`。请用服务的 `Environment=` 明确指定配置目录的绝对路径。存在未加载的服务变更、环境文件覆盖或配置目录不一致时，先核实原服务的实际配置。不要通过初始化新卷来处理冲突。

若另一个已启用或运行中的服务也使用本项目目录，脚本会在更新依赖前停止。切换服务时，先核实服务归属，备份原服务定义、配置目录和数据库。在获批的维护窗口内停止原服务并取消其开机自启，确认没有其他写入进程，再使用原配置目录执行 `bash start.sh --deploy`。变更服务定义后须重新加载 systemd 配置。需要回退时先停止新服务，核实数据库兼容性后按备份恢复原服务，避免两个进程同时写入。

升级前核对 `settings.json` 的数据库端口、密码和加密密钥，确认 `compose.json` 的项目名 `name`、数据库镜像和卷与原部署一致。外部卷必须提供 `volumes.database.external: true` 和实际卷名 `name`。部署只生成数据库服务配置。原配置、卷或容器身份不明确时请停止操作并从备份核实。

## 6. 更新与备份

已有部署须先确认服务器运行 PostgreSQL 16 且提供 pgvector。脚本在迁移备份和库名切换前检查此条件，并保留现有 Compose 配置中的数据库镜像。旧 `postgres:16-alpine` 镜像缺少 `vector` 扩展，下载新镜像也不会替换旧容器。请先备份原库和配置，在单独授权的维护窗口验证备份可恢复到带 pgvector 的 PostgreSQL 16，再安排切换。Alpine 和 Bookworm 使用不同的系统库，切换时请使用经验证的逻辑备份与恢复流程。`vector` 扩展由 Alembic 创建。

- **更新管理台**。记录当前可用提交，在维护窗口执行文末命令。部署脚本会安装依赖、构建网页、运行迁移并重启管理台。浏览器需要重新登录，再按第 4 节核验登录和对话。
- **备份**。在维护窗口暂停管理台和其他数据库写入方。一份 `echo_console` 逻辑归档涵盖账号、聊天、提醒、知识文档及嵌入、诊断事件元数据和工作流。另行保管 `.echo-console/` 中的部署密钥和配置及数据库角色。日常归档排除诊断正文及旧版追踪文件 `agent-trace.sqlite3*`。

```bash
DB=$(python3 scripts/setup_console.py --database-name) &&
(umask 077; docker compose -f "${ECHO_CONSOLE_DIR:-.echo-console}/compose.json" exec -T database pg_dump -U postgres -d "$DB" --exclude-table-data=public.body -Fc > "$HOME/admin-$(date +%Y%m%d-%H%M%S).dump")
```

执行更新前请核对当前库名，按实际库名备份。

```bash
cd "$HOME/robot"
git rev-parse HEAD
git pull --ff-only origin main && bash start.sh --deploy
```

旧版聊天、知识库、请求追踪 SQLite 文件及独立差旅库保留在原位置。本次切换不导入其中的记录。管理台已有的 PostgreSQL 账号和配置继续沿用。

### 自动版本备份

数据库命令在 `.echo-console/backups/managed-<集群标识>-<数据库OID>/` 中保存 PostgreSQL 自定义格式归档。执行迁移前会重新备份源版本（尚无 Alembic 版本时记为 `base`），完整校验后原子替换该版本的归档。迁移完成后，先校验并保存目标版本，再按当前迁移图保留当前版本和最近两个已有有效归档的历史版本。当前版本已就绪且归档有效时，重复运行只校验归档。手工备份、旧版遗留备份以及超出当前迁移图的备份继续保留。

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

如部署使用不同的库名，经单独核实和授权后，在升级命令所在终端设置 `export ECHO_PREVIOUS_DATABASE=previous_database`，将示例值替换为核实过的原应用库名（以英文字母或下划线开头，仅含英文字母、数字和下划线，最多 63 个字符）。脚本校验集群身份并备份原库后才会切换到 `echo_console`，保留原卷和数据库 OID。切换完成后执行 `unset ECHO_PREVIOUS_DATABASE`。

两个名称同时存在、均不存在、原卷丢失或原库仍有连接时请停止并排查。不要创建空卷替代旧卷。需要回退时先停止写入，备份当前库和配置，在隔离环境确认原版本兼容性和备份可恢复性后，再按已批准的恢复方案操作。
