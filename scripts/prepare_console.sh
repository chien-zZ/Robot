#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
umask 077

if [[ "$(uname -m)" != x86_64 ]]; then
  echo '此 NapCat 镜像需要 x86_64 Linux。' >&2
  exit 1
fi
node -e "const [major, minor] = process.versions.node.split('.').map(Number); if (major !== 24 || minor < 15) process.exit(1)" || {
  echo '请安装 Node.js 24.15 或更高的 24.x 版本，并确认 npm 可用。' >&2
  exit 1
}
docker compose version >/dev/null
image=mlikiowa/napcat-docker:v4.18.42
expected=sha256:696e9574a0f6fb2f86cbecba8a32048f2a5823117dc9b13c6c02637ad890fa8b
if [[ "$(docker image inspect "$image" --format '{{.Id}}')" != "$expected" ]]; then
  echo '请先按部署手册导入已校验的 amd64 NapCat 镜像。' >&2
  exit 1
fi

npm --prefix backend ci --omit=dev
npm --prefix frontend ci --include=dev
npm --prefix frontend run build
python3 -m venv .venv
.venv/bin/python -m pip install -r backend/console-db/requirements.txt
if [[ ! -f .qq-console/settings.json ]]; then
  python3 scripts/setup_console.py --slots 2
fi

dc=(docker compose -f .qq-console/compose.json)
"${dc[@]}" config --quiet
"${dc[@]}" up -d database
ready=false
for attempt in {1..45}; do
  if "${dc[@]}" exec -T database pg_isready -q -U postgres -d qq_console; then
    ready=true
    break
  fi
  sleep 2
done
if [[ "$ready" != true ]]; then
  echo '数据库尚未就绪，请检查 docker compose -f .qq-console/compose.json logs database 后重试。' >&2
  exit 1
fi
.venv/bin/python -m alembic -c backend/console-db/alembic.ini upgrade head
"${dc[@]}" up -d
echo '管理台程序、数据库和 QQ 实例已准备好。请按手册启动 qq-console.service。'
