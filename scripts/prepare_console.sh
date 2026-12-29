#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
umask 077
source scripts/console_runtime.sh
stage=环境检查
trap 'rc=$?; printf "启动失败（%s，退出码 %s）。修复后可重新执行 bash start.sh --deploy。\n" "$stage" "$rc" >&2; exit "$rc"' ERR

[[ "$(uname -s)/$(uname -m)" == Linux/x86_64 ]] || die '此部署入口需要 Linux x86_64。'
for tool in docker systemctl curl python3 flock uv; do
  command -v "$tool" >/dev/null || die "缺少 $tool，请先安装服务器运行环境。"
done
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || die '需要 Python 3.10+。'
if [[ ${1:-} != --initialize && ! -f "$state/database.bootstrap" ]]; then
  [[ -f "$state/settings.json" && -f "$state/compose.json" ]] ||
    die '请通过 ECHO_CONSOLE_DIR 指定原配置目录。仅全新部署使用 bash start.sh --deploy --initialize。'
fi
lock_console --deploy
database_image=$(python3 scripts/setup_console.py --database-image)
if ! python3 -c 'import venv, ensurepip' 2>/dev/null; then
  stage=安装Python虚拟环境组件
  python_version=$(python3 -c 'import sys; print(f"{sys.version_info.major}.{sys.version_info.minor}")')
  command -v apt-get >/dev/null || die "请为 Python $python_version 安装 venv 和 ensurepip 后重试。"
  "${admin[@]}" apt-get update
  "${admin[@]}" apt-get install -y "python${python_version}-venv"
  python3 -c 'import venv, ensurepip' 2>/dev/null ||
    die "当前 python3 仍缺少 ensurepip，请确认 PATH 使用已安装 venv 的系统 Python。"
  stage=环境检查
fi
manage enable --now docker.service
docker info >/dev/null
docker compose version >/dev/null

stage=准备PostgreSQL镜像
if ! docker image inspect "$database_image" >/dev/null 2>&1; then
  docker pull "$database_image"
fi

node_ready() {
  command -v npm >/dev/null && node -e 'const [m,n]=process.versions.node.split(".").map(Number); process.exit(+(m!==24 || n<15))' 2>/dev/null
}
if ! node_ready; then
  stage=准备项目专用Node
  runtime="$state/node"
  export PATH="$runtime/bin:$PATH"
  if ! node_ready; then
    mkdir -p "$runtime"
    docker run --rm --network none --user "$(id -u):$(id -g)" -v "$runtime:/runtime" node:24-bookworm-slim sh -ec '
      mkdir -p /runtime/bin /runtime/lib/node_modules
      cp /usr/local/bin/node /runtime/bin/node
      cp -R /usr/local/lib/node_modules/npm /runtime/lib/node_modules/
      ln -sf ../lib/node_modules/npm/bin/npm-cli.js /runtime/bin/npm
    '
    node_ready || die '项目专用 Node 无法启动，请检查主机系统库，或安装 Node 24.15+ 的 24.x 版本。'
  fi
fi

stage=准备管理台
# Daily startup must not run a partially deployed release.
touch "$state"/deploy.pending
# npm ci replaces live dependencies. Stop the old worker before replacing them.
if systemctl is-active --quiet "$unit"; then manage stop "$unit"; fi
npm --prefix backend ci --omit=dev
npm --prefix frontend ci --include=dev
npm --prefix frontend run build
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/console-db/requirements.txt
stage=安装知识库运行环境
uv sync --project backend/knowledge --locked --no-dev
stage=迁移管理台数据库
npm --prefix backend run db:upgrade -- --deploy "$@"
stage=检查知识库数据库
env -u MYPROJECT_KB_DATABASE_OPTIONS backend/knowledge/.venv/bin/python -m myproject_kb check

stage=安装并启动管理服务
python3 - "$(command -v node)" "$(id -un)" "$(command -v docker)" "$(command -v python3)" <<'PY'
from pathlib import Path
import json
import os
import sys
root = Path.cwd()
state = Path(os.environ["ECHO_CONSOLE_DIR"])
node, user, docker, python = sys.argv[1:]
def literal(value):
    return str(value).replace("%", "%%")
def quoted(value):
    return json.dumps(literal(value), ensure_ascii=False)
path = ":".join(dict.fromkeys([str(Path(p).parent) for p in (node, docker, python)] + ["/usr/local/bin", "/usr/bin", "/bin"]))
(state / "echo-console.service").write_text(f"""[Unit]
Description=Echo Web application
Requires=docker.service
After=docker.service network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User={user}
WorkingDirectory={literal(root)}
ExecStart=:{quoted(node)} {quoted(root / "backend/console.mjs")}
Environment={quoted("PATH=" + path)}
Environment={quoted("ECHO_CONSOLE_DIR=" + str(state))}
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=multi-user.target
""", encoding="utf-8")
PY
"${admin[@]}" install -m 0644 "$state/$unit" "/etc/systemd/system/$unit"
manage daemon-reload
check_service_directory
[[ -n "$existing_dir" ]] || die '安装后未找到管理服务。'
manage enable "$unit"
manage restart "$unit"

stage=检查服务
check_console
rm -f "$state"/deploy.pending
printf '首次部署请在交互式终端执行 "%s" scripts/setup_console_admin.mjs。\n' "$(command -v node)"
