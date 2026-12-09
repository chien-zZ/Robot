# Shared by Linux deployment and daily startup. Call from the repository root.
unit=qq-console.service
dc=(docker compose -f .qq-console/compose.json)
admin=()
if (( EUID != 0 )); then admin=(sudo); fi
manage() { "${admin[@]}" systemctl "$@"; }
die() { echo "$*" >&2; exit 1; }

lock_console() {
  if [[ -e .qq-console/settings.json && "$(stat -c %u .qq-console/settings.json)" != "$(id -u)" ]]; then
    die '请使用原安装用户执行，以保留配置文件的所有权。'
  fi
  exec 9>.qq-console/start.lock
  flock -n 9 || die '另一个启动任务正在执行。'
  existing_dir=$(systemctl show "$unit" -p WorkingDirectory --value 2>/dev/null || true)
  if [[ -n "$existing_dir" && "$existing_dir" != "$(pwd -P)" && "$existing_dir" != "$PWD" ]]; then
    die "此主机的 $unit 属于 $existing_dir，请在原部署目录执行。"
  fi
}

start_other_services() {
  local configured service
  local -a services=()
  configured=$("${dc[@]}" config --services)
  while IFS= read -r service; do
    if [[ "$service" != database ]]; then services+=("$service"); fi
  done <<< "$configured"
  if (( ${#services[@]} )); then "${dc[@]}" up -d --no-deps "$@" "${services[@]}"; fi
}

check_console() {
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
  printf '管理台 %s 已启动。\n' "$url"
}
