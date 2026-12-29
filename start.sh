#!/usr/bin/env bash
set -Eeuo pipefail
cd "$(dirname "$0")"
if [[ ${1:-} == --deploy ]] && { (( $# == 1 )) || { (( $# == 2 )) && [[ $2 == --initialize ]]; }; }; then
  shift
  exec bash scripts/prepare_console.sh "$@"
elif (( $# != 0 )); then
  echo '用法：bash start.sh [--deploy [--initialize]]' >&2
  exit 2
fi

umask 077
source scripts/console_runtime.sh
[[ -f "$state"/settings.json && -f "$state"/compose.json ]] ||
  die '缺少管理台配置。首次安装请运行 bash start.sh --deploy --initialize；已有安装请先从备份恢复配置。'
lock_console
[[ ! -e "$state"/deploy.pending ]] || die '上次部署尚未完成，请修复后重新运行 bash start.sh --deploy。'
[[ -n "$existing_dir" ]] || die '无法确认已安装的 echo-console.service，请检查 systemd；请核对原服务与存储配置。'
if [[ -x "$state"/node/bin/node ]]; then export PATH="$state/node/bin:$PATH"; fi
npm --prefix backend run db:upgrade -- --daily
manage start "$unit"
check_console
