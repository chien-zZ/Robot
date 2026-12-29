# Shared by Linux deployment and daily startup. Call from the repository root.
unit=echo-console.service
state=${ECHO_CONSOLE_DIR-"$PWD/.echo-console"}
[[ "$state" = /* ]] || { echo 'ECHO_CONSOLE_DIR 必须是配置目录的绝对路径。' >&2; exit 1; }
export ECHO_CONSOLE_DIR="$state"
dc=(docker compose -f "$state"/compose.json)
admin=()
if (( EUID != 0 )); then admin=(sudo); fi
manage() { "${admin[@]}" systemctl "$@"; }
die() { echo "$*" >&2; exit 1; }

check_service_directory() {
  local load configured
  existing_dir=
  load=$(systemctl show "$unit" -p LoadState --value) || [[ $load == not-found ]] || die '无法核对管理服务。'
  if [[ $load == not-found ]]; then return; fi
  [[ $load == loaded ]] || die "请先核对 $unit 的加载状态。"
  existing_dir=$(systemctl show "$unit" -p WorkingDirectory --value)
  [[ "$existing_dir" -ef . ]] || die "此主机的 $unit 属于其他目录，请在原部署目录执行。"
  # Parse manager-provided quoting without evaluating or printing the environment.
  configured=$(systemctl show "$unit" -p Environment -p EnvironmentFiles -p UnsetEnvironment -p NeedDaemonReload |
    python3 -c '
import shlex, sys
props = dict(line.rstrip("\n").split("=", 1) for line in sys.stdin if "=" in line)
key = "ECHO_CONSOLE_DIR"
values = [s.partition("=")[2] for s in shlex.split(props.get("Environment", "")) if s.startswith(key + "=")]
if props.get("EnvironmentFiles") or key in props.get("UnsetEnvironment", "") or props.get("NeedDaemonReload") == "yes":
    sys.exit("请核对服务的环境覆盖设置，重新加载服务配置后再试。")
if len(values) != 1 or not values[0].startswith("/"):
    sys.exit("无法确认管理服务的 ECHO_CONSOLE_DIR，请核对服务配置。")
print(values[0])
')
  [[ "$configured" -ef "$state" ]] || die "所选 ECHO_CONSOLE_DIR 与 $unit 配置目录不一致，请核对原部署。"
  [[ -f "$state/settings.json" ]] || die '已安装的管理台缺少 settings.json，请从备份恢复原配置后重试。'
}

check_checkout_owner() {
  local enabled running other info
  enabled=$(systemctl list-unit-files --type=service --state=enabled,enabled-runtime --no-legend --no-pager --full)
  running=$(systemctl list-units --type=service --state=running,activating --no-legend --no-pager --full --plain)
  while read -r other _; do
    [[ $other == *.service && $other != "$unit" && $other != *@.service ]] || continue
    info=$(systemctl show -p WorkingDirectory -p ExecStart -- "$other")
    while IFS= read -r line; do
      if [[ $line == WorkingDirectory=* && ${line#*=} -ef . ]] ||
          [[ $line == ExecStart=* && $line == *"$(pwd -P)/backend/console.mjs"* ]]; then
        die "服务 $other 也使用此项目目录。请先核对并完成服务切换。"
      fi
    done <<< "$info"
  done <<< "$enabled
$running"
}

lock_console() {
  check_service_directory
  check_checkout_owner
  if [[ ${1:-} == --deploy ]]; then
    mkdir -p "$state"
  elif [[ -z "$existing_dir" ]]; then
    die "未安装 $unit，请先核对原部署。"
  fi
  if [[ -e "$state"/settings.json && "$(stat -c %u "$state"/settings.json)" != "$(id -u)" ]]; then
    die '请使用原安装用户执行，以保留配置文件的所有权。'
  fi
  exec 9>"$state"/start.lock
  flock -n 9 || die '另一个启动任务正在执行。'
}

check_console() {
  local port url running option
  for option in --admin-port --chat-port; do
    port=$(python3 scripts/setup_console.py "$option")
    url="http://127.0.0.1:$port/"
    curl -fsS --max-time 4 --retry 15 --retry-connrefused --retry-delay 1 -o /dev/null "${url}healthz"
    curl -fsS --max-time 4 -o /dev/null "$url"
    printf '网页 %s 已启动。\n' "$url"
  done
  systemctl is-active --quiet "$unit" || die "后台未就绪，请执行 journalctl -u $unit -n 40 --no-pager"
  running=$("${dc[@]}" ps --status running --services database)
  grep -Fxq database <<< "$running" || die '数据库容器未运行，请检查部署配置。'
  "${dc[@]}" ps database
}
