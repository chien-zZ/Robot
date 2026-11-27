#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
umask 077
unit=qq-console.service
stage=环境检查
trap 'rc=$?; printf "启动失败（%s，退出码 %s）。修复后可重新执行 bash start.sh。\n" "$stage" "$rc" >&2; exit "$rc"' ERR
die() { echo "$*" >&2; exit 1; }

[[ "$(uname -s)/$(uname -m)" == Linux/x86_64 ]] || die '此部署入口需要 Linux x86_64。'
for tool in docker systemctl curl python3 flock sha256sum; do
  command -v "$tool" >/dev/null || die "缺少 $tool，请先安装服务器运行环境。"
done
python3 -c 'import sys; sys.exit(sys.version_info < (3, 10))' || die '需要 Python 3.10+。'
if [[ -e .qq-console/settings.json && "$(stat -c %u .qq-console/settings.json)" != "$(id -u)" ]]; then
  die '请使用原安装用户执行，以保留配置文件的所有权。'
fi
mkdir -p .qq-console
exec 9>.qq-console/start.lock
flock -n 9 || die '另一个启动任务正在执行。'
admin=()
if (( EUID != 0 )); then admin=(sudo); fi
manage() { "${admin[@]}" systemctl "$@"; }
existing_dir=$(systemctl show "$unit" -p WorkingDirectory --value 2>/dev/null || true)
if [[ -n "$existing_dir" && "$existing_dir" != "$(pwd -P)" && "$existing_dir" != "$PWD" ]]; then
  die "此主机的 $unit 属于 $existing_dir，请在原部署目录执行。"
fi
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
if [[ ! -f .qq-console/settings.json ]]; then
  volumes=$(docker volume ls -q --filter label=com.docker.compose.project=qq-console-local)
  if [[ -n "$volumes" || -e .qq-console/compose.json || -e .qq-console/admin-password.txt ]]; then
    die '检测到旧管理台数据但缺少 settings.json，请从备份恢复原配置后重新启动。'
  fi
fi

node_ready() {
  command -v npm >/dev/null && node -e 'const [m,n]=process.versions.node.split(".").map(Number); process.exit(+(m!==24 || n<15))' 2>/dev/null
}
if ! node_ready; then
  stage=准备项目专用Node
  runtime="$PWD/.qq-console/node"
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

stage=校验NapCat镜像
image=mlikiowa/napcat-docker:v4.18.42
expected=sha256:696e9574a0f6fb2f86cbecba8a32048f2a5823117dc9b13c6c02637ad890fa8b
if ! docker image inspect "$image" >/dev/null 2>&1; then
  mkdir -p .qq-runtime
  pkg=.qq-runtime/napcat-v4.18.42-amd64.tar
  digest=85e3fd02b58fd836a0177734b6ff77a896000bcfcf209b3b200d7e8b8452df7c
  if [[ ! -f "$pkg" ]]; then
    url=https://github.com/XingYunStar/NapCatQQ/releases/download/v4.18.42/napcat-docker-v4.18.42-amd64.tar
    curl -fL --retry 3 -o "$pkg.part" "$url"
    echo "$digest  $pkg.part" | sha256sum -c -
    mv "$pkg.part" "$pkg"
  fi
  echo "$digest  $pkg" | sha256sum -c -
  docker load -i "$pkg"
fi
[[ "$(docker image inspect "$image" --format '{{.Id}}')" == "$expected" ]] || die '已有 NapCat 镜像与发布版本不符，请核对固定版本镜像。'

stage=准备管理台
# npm ci replaces live dependencies. Stop the old worker before replacing them.
if systemctl is-active --quiet "$unit"; then manage stop "$unit"; fi
npm --prefix backend ci --omit=dev
npm --prefix frontend ci --include=dev
npm --prefix frontend run build
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/console-db/requirements.txt
python3 scripts/setup_console.py

stage=启动数据库
dc=(docker compose -f .qq-console/compose.json)
"${dc[@]}" config --quiet
"${dc[@]}" up -d database
for attempt in {1..45}; do
  if "${dc[@]}" exec -T database pg_isready -h 127.0.0.1 -q -U postgres -d qq_console; then break; fi
  if (( attempt == 45 )); then die '数据库尚未就绪，请执行 docker compose -f .qq-console/compose.json logs database'; fi
  sleep 2
done
stage=迁移qq_console数据库
.venv/bin/python -m alembic -c backend/console-db/alembic.ini upgrade head
.venv/bin/python -m alembic -c backend/console-db/alembic.ini current

stage=启动QQ实例
"${dc[@]}" up -d
stage=安装并启动管理服务
python3 - "$(command -v node)" "$(id -un)" "$(command -v docker)" "$(command -v python3)" <<'PY'
from pathlib import Path
import json
import sys
root = Path.cwd()
node, user, docker, python = sys.argv[1:]
def literal(value):
    return str(value).replace("%", "%%")
def quoted(value):
    return json.dumps(literal(value), ensure_ascii=False)
path = ":".join(dict.fromkeys([str(Path(p).parent) for p in (node, docker, python)] + ["/usr/local/bin", "/usr/bin", "/bin"]))
(root / ".qq-console/qq-console.service").write_text(f"""[Unit]
Description=QQ multi-account console
Requires=docker.service
After=docker.service network-online.target
StartLimitIntervalSec=0

[Service]
Type=simple
User={user}
WorkingDirectory={literal(root)}
ExecStart=:{quoted(node)} {quoted(root / "backend/console.mjs")}
Environment={quoted("PATH=" + path)}
Restart=always
RestartSec=5
UMask=0077

[Install]
WantedBy=multi-user.target
""", encoding="utf-8")
PY
"${admin[@]}" install -m 0644 .qq-console/qq-console.service "/etc/systemd/system/$unit"
manage daemon-reload
manage enable "$unit"
manage restart "$unit"

stage=检查服务
port=$(python3 -c 'import json; print(int(json.load(open(".qq-console/settings.json"))["port"]))')
url="http://127.0.0.1:$port/"
curl -fsS --max-time 4 --retry 15 --retry-connrefused --retry-delay 1 -o /dev/null "${url}healthz"
curl -fsS --max-time 4 -o /dev/null "$url"
systemctl is-active --quiet "$unit" || die "后台未就绪，请执行 journalctl -u $unit -n 40 --no-pager"
running=$("${dc[@]}" ps --status running --services)
configured=$("${dc[@]}" config --services)
while IFS= read -r service; do
  grep -Fxq "$service" <<< "$running" || die "容器 $service 未运行，请执行 docker compose -f .qq-console/compose.json ps -a"
done <<< "$configured"
"${dc[@]}" ps
printf '数据库迁移完成，管理台 %s 已启动。\n管理员口令文件：%s/.qq-console/admin-password.txt\n' "$url" "$PWD"
