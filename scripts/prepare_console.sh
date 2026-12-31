#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")/.."
umask 077
source scripts/console_runtime.sh
stage=环境检查
retry_advice='修复后可重新执行 bash start.sh --deploy。'
trap 'rc=$?; printf "启动失败（%s，退出码 %s）。%s\n" "$stage" "$rc" "$retry_advice" >&2; exit "$rc"' ERR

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
    # The failed probe may have cached a different node executable.
    hash -r
    node_ready || die '项目专用 Node 无法启动，请检查主机系统库，或安装 Node 24.15+ 的 24.x 版本。'
  fi
fi

frontend_disks() {
  local path mount_device tree
  path=$(realpath -m -- "$1") || return 1
  # New output and cache directories inherit the nearest existing mount.
  while [[ ! -e "$path" ]]; do
    path=$(dirname -- "$path") || return 1
  done
  mount_device=$(findmnt -nro MAJ:MIN --target "$path") || return 1
  [[ $mount_device =~ ^[0-9]+:[0-9]+$ ]] || return 1
  # NAME keeps the inverse dependency tree in JSON. Every branch must end at a disk.
  tree=$(lsblk -sJo NAME,TYPE,MAJ:MIN "/dev/block/$mount_device") || return 1
  python3 -c '
import json, re, sys
nodes = json.load(sys.stdin)["blockdevices"]
if not nodes:
    sys.exit(1)
while nodes:
    node = nodes.pop()
    if node.get("children"):
        nodes.extend(node["children"])
    elif node.get("type") == "disk" and re.fullmatch(r"[0-9]+:[0-9]+", node.get("maj:min") or ""):
        print(node["maj:min"])
    else:
        sys.exit(1)
' <<< "$tree"
}

discover_frontend_disks() {
  local npm_cache path
  npm_cache=$(npm --prefix frontend config get cache) || die "$stage：无法读取 npm 缓存配置。"
  [[ $npm_cache == /* && $npm_cache != *$'\n'* ]] || die "$stage：npm 缓存路径无效。"
  for path in . frontend frontend/node_modules frontend/dist; do
    frontend_disks "$path" || die "$stage：无法识别 $path 的全部底层磁盘。"
  done
  for path in "$npm_cache" "$npm_cache/_cacache"; do
    frontend_disks "$path" || die "$stage：无法识别 npm 缓存的全部底层磁盘。"
  done
}

frontend_scope() {
  if (( EUID == 0 )); then
    run_frontend_scope "$@"
  else
    # Snapshot before locals shadow exported values. Reopen the pipe only after
    # setpriv, outside sudo's argument and stdin logs. A final NUL marks success.
    run_frontend_scope "$@" 8< <(/usr/bin/env -0 && printf '\0')
  fi
}

run_frontend_scope() {
  local scope="echo-frontend-$$-$RANDOM.scope"
  printf '%s（%s）：CPU 75%%，内存高水位 768 MiB、上限 1 GiB，每盘读 20 MB/s、写 10 MB/s，设备 %s。\n' \
    "$stage" "$scope" "${disks[*]}"
  local run=(/usr/bin/systemd-run --scope --quiet --unit="$scope" --no-ask-password "${limits[@]}" --)
  local check=(/bin/bash scripts/setup_frontend_scope.sh "$scope" "$EUID" "${disks[*]}" "$@")
  if (( EUID == 0 )); then
    "${run[@]}" "${check[@]}"
    return
  fi

  local gid groups
  gid=$(/usr/bin/id -g) || return 1
  groups=$(/usr/bin/id -G) || return 1
  sudo -n "${run[@]}" /usr/bin/setpriv --reuid="$EUID" --regid="$gid" --groups="${groups// /,}" -- \
    /usr/bin/python3 -IS -c '
import os, sys
if os.geteuid() == 0:
    sys.exit("未恢复部署用户。")
os.umask(0o077)
os.chdir(sys.argv[1] + "/cwd")
with open(sys.argv[1] + "/fd/8", "rb") as pipe:
    data = pipe.read()
if not data.endswith(b"\0\0"):
    sys.exit("无法完整读取部署用户环境。")
env = dict(item.split(b"=", 1) for item in data[:-2].split(b"\0"))
os.execve(sys.argv[2], sys.argv[2:], env)
' "/proc/$$" "${check[@]}" 8<&-
}

stage=前端资源限制预检
if [[ ${1:-} == --initialize && -z $existing_dir && ! -e $state/settings.json && ! -e $state/compose.json && ! -e $state/database.bootstrap ]]; then
  retry_advice='修复后，仅在确认仍是空环境且尚未创建数据库卷时重新执行 bash start.sh --deploy --initialize。'
fi
for tool in /usr/bin/systemd-run findmnt lsblk realpath; do
  command -v "$tool" >/dev/null || die "$stage：缺少 $tool。$retry_advice"
done
devices=$(discover_frontend_disks | sort -u) || die "$retry_advice"
mapfile -t disks <<< "$devices"
limits=(-p CPUQuota=75% -p MemoryHigh=768M -p MemoryMax=1G -p MemorySwapMax=0)
for disk in "${disks[@]}"; do
  limits+=(-p "IOReadBandwidthMax=/dev/block/$disk 20000000" -p "IOWriteBandwidthMax=/dev/block/$disk 10000000")
done
frontend_scope || {
  rc=$?
  printf '%s：请检查 sudo 授权、临时 scope 权限和 cgroup v2 的 CPU、内存及磁盘限速支持。%s\n' "$stage" "$retry_advice" >&2
  exit "$rc"
}

stage=准备管理台
# Daily startup must not run a partially deployed release.
touch "$state"/deploy.pending
# npm ci replaces live dependencies. Stop the old worker before replacing them.
if systemctl is-active --quiet "$unit"; then manage stop "$unit"; fi
npm --prefix backend ci --omit=dev
stage=安装前端依赖
frontend_scope npm --prefix frontend ci --include=dev
stage=构建前端
frontend_scope npm --prefix frontend run build
stage=安装数据库工具
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/console-db/requirements.txt
stage=安装知识库运行环境
uv sync --project backend/knowledge --locked --no-dev
stage=迁移管理台数据库
retry_advice='修复后可重新执行 bash start.sh --deploy。'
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
