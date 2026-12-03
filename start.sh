#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")"
if (( $# == 1 )) && [[ $1 == --deploy ]]; then
  exec bash scripts/prepare_console.sh
elif (( $# != 0 )); then
  echo '用法：bash start.sh [--deploy]' >&2
  exit 2
fi

umask 077
source scripts/console_runtime.sh
[[ -f .qq-console/settings.json && -f .qq-console/compose.json ]] ||
  die '缺少管理台配置。首次安装请运行 bash start.sh --deploy；已有安装请先从备份恢复配置。'
lock_console
[[ ! -e .qq-console/deploy.pending ]] || die '上次部署尚未完成，请修复后重新运行 bash start.sh --deploy。'
[[ -n "$existing_dir" ]] || die '无法确认已安装的 qq-console.service，请检查 systemd；首次部署请运行 bash start.sh --deploy。'
database_volume=$("${dc[@]}" config --format json | python3 -c 'import json, sys; print(json.load(sys.stdin)["volumes"]["database"]["name"])')
docker volume inspect "$database_volume" >/dev/null || die '无法访问已部署的数据库卷，请检查 Docker 权限和备份。'
"${dc[@]}" up -d --pull never --no-build --no-recreate
wait_for_database
manage start "$unit"
check_console
