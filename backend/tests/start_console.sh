#!/usr/bin/env bash
# Run in Linux. Docker, the service manager and package installers use an isolated fixture.
set -euo pipefail
project=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
cd "$fixture"
mkdir -p scripts bin backend/console-db frontend 'cache volume'
cp "$project/backend/console-db/database-name.json" backend/console-db/
cp "$project/backend/console-ports.json" backend/
cp "$project/start.sh" .
cp "$project/scripts/"{prepare_console.sh,console_runtime.sh,setup_console.py,setup_frontend_scope.sh} scripts/
# Redirect the system binary and kernel files only in the fixture copies.
sed -i 's|/usr/bin/systemd-run|systemd-run|g' scripts/prepare_console.sh
sed -i 's|/proc/self/cgroup|fixture.cgroup|; s|/sys/fs/cgroup|fixture.sys|; /^base=/a export IN_SCOPE=$base' scripts/setup_frontend_scope.sh
unset ECHO_CONSOLE_DIR
export REAL_PYTHON=$(command -v python3)
export PATH="$PWD/bin:$PATH"
export GOMAXPROCS=4 npm_config_cache="$PWD/cache volume/new/cache" NPM_TOKEN=fixture-private-value
export cache=$'caller-npmrc-value=1\n$HOME'
export gid=caller-gid groups=caller-groups
export EXPECTED_USER=$EUID EXPECTED_ROOT=$PWD
cat > bin/driver <<'SH'
#!/usr/bin/env bash
set -eu
printf '%s %s\n' "$(basename "$0")" "$*" >> commands.log
if [[ $(basename "$0") == systemd-run && $EUID != 0 ]]; then
  [[ -z ${NPM_TOKEN+x} && -z ${GOMAXPROCS+x} ]]
elif [[ -z ${IN_SCOPE:-} ]]; then
  [[ $GOMAXPROCS == 4 ]]
else
  [[ $(basename "$0") == npm && $GOMAXPROCS == 1 ]]
fi
case "$(basename "$0")" in
  sudo)
    (( EUID != 0 ))
    if [[ $1 == -n ]]; then
      [[ $2 == systemd-run ]]
      [[ ! -e denied.sudo ]] || exit 77
      if [[ -e expired.sudo && $* == *'run build' ]]; then exit 78; fi
      shift 2
      umask 022
      exec env -i PATH=/usr/bin:/bin "$PWD/bin/systemd-run" "$@"
    fi
    [[ $1 == systemctl || $1 == install || $1 == apt-get ]]
    exec "$@" ;;
  findmnt)
    case "${@: -1}" in
      "$PWD"|"$PWD/frontend") echo 8:1 ;;
      "$PWD/frontend/node_modules") echo 8:17 ;;
      "$PWD/frontend/dist") echo 8:33 ;;
      "$PWD/cache volume"|"$npm_config_cache") echo 259:2 ;;
      "$npm_config_cache/_cacache") echo 8:49 ;;
      *) exit 1 ;;
    esac ;;
  lsblk)
    extra=
    case "${@: -1}" in
      /dev/block/8:1) device=8:0 ;;
      /dev/block/8:17) device=8:16 ;;
      /dev/block/8:33)
        device=8:32
        if [[ -e mixed.disk ]]; then extra='{"type":"loop","maj:min":"7:0"},'; fi ;;
      /dev/block/8:49) device=8:48 ;;
      /dev/block/259:2)
        [[ ! -e missing.disk ]] || exit 1
        device=259:0 ;;
      *) exit 1 ;;
    esac
    printf '{"blockdevices":[{"type":"lvm","children":[%s{"type":"disk","maj:min":"%s"}]}]}\n' "$extra" "$device" ;;
  systemd-run)
    [[ ! -e denied.scope ]] || exit 76
    [[ $1 == --scope && $3 == --unit=*.scope && $4 == --no-ask-password ]]
    scope=${3#--unit=}
    shift 4
    [[ $* == '-p CPUQuota=75% -p MemoryHigh=768M -p MemoryMax=1G -p MemorySwapMax=0 '* ]]
    shift 8
    devices=(259:0 8:0)
    if [[ -d frontend/dist ]]; then devices+=(8:16 8:32 8:48); fi
    for device in "${devices[@]}"; do
      [[ $1 == -p && $2 == "IOReadBandwidthMax=/dev/block/$device 20000000" ]]
      [[ $3 == -p && $4 == "IOWriteBandwidthMax=/dev/block/$device 10000000" ]]
      shift 4
    done
    [[ $1 == -- ]]
    shift
    if (( EUID != 0 )); then
      groups=$(id -G)
      [[ $1 == /usr/bin/setpriv && $2 == "--reuid=$EUID" && $3 == "--regid=$(id -g)" ]]
      [[ $4 == "--groups=${groups// /,}" && $5 == -- && $6 == /usr/bin/python3 ]]
      # The fixture never elevated. Execute the real environment restore as the caller.
      shift 5
    else
      [[ $1 == /bin/bash && $2 == scripts/setup_frontend_scope.sh ]]
    fi
    IN_SCOPE="fixture.sys/system.slice/$scope"
    mkdir -p "$IN_SCOPE"
    echo "0::/system.slice/$scope" > fixture.cgroup
    echo '75000 100000' > "$IN_SCOPE/cpu.max"
    echo 805306368 > "$IN_SCOPE/memory.high"
    echo 1073741824 > "$IN_SCOPE/memory.max"
    echo 'oom_kill 0' > "$IN_SCOPE/memory.events"
    if [[ ! -e no.swap ]]; then echo 0 > "$IN_SCOPE/memory.swap.max"; fi
    for device in "${devices[@]}"; do
      if [[ -e missing.io && $device == 8:48 ]]; then continue; fi
      echo "$device wbps=10000000 rbps=20000000 riops=max wiops=max"
    done > "$IN_SCOPE/io.max"
    if [[ -e missing.cpu ]]; then echo 'max 100000' > "$IN_SCOPE/cpu.max"; fi
    if [[ -e missing.memory ]]; then rm "$IN_SCOPE/memory.high"; fi
    if [[ -e bad.swap ]]; then echo max > "$IN_SCOPE/memory.swap.max"; fi
    if [[ -e lost.limit && $* == *'run build' ]]; then echo max > "$IN_SCOPE/memory.max"; fi
    if (( EUID != 0 )); then cd /; fi
    exec "$@" ;;
  apt-get)
    if [[ "$1" == install ]]; then
      expected=$("$REAL_PYTHON" -c 'import sys; print(f"python{sys.version_info.major}.{sys.version_info.minor}-venv")')
      [[ "$*" == "install -y $expected" ]]
      rm missing.ensurepip
    fi ;;
  sleep) exit 0 ;;
  node) [[ $0 == "$PWD/.echo-console/node/bin/node" ]] ;;
  npm)
    [[ $EUID == "$EXPECTED_USER" && $PWD == "$EXPECTED_ROOT" ]]
    [[ $cache == $'caller-npmrc-value=1\n$HOME' && $ECHO_CONSOLE_DIR == "$PWD/.echo-console" ]]
    [[ $0 == "$PWD/.echo-console/node/bin/npm" && $(command -v node) == "$PWD/.echo-console/node/bin/node" ]]
    [[ $NPM_TOKEN == fixture-private-value && $npm_config_cache == "$PWD/cache volume/new/cache" ]]
    if [[ $* == '--prefix frontend config get cache' ]]; then
      echo "$npm_config_cache"
    elif [[ $* == '--prefix frontend '* ]]; then
      [[ -n ${IN_SCOPE:-} && -f .echo-console/deploy.pending && ! -e service.active ]]
      [[ $gid == caller-gid && $groups == caller-groups && $(umask) == 0077 ]]
      case "$*" in
        '--prefix frontend ci --include=dev') [[ ! -e fail.ci ]] || exit 32 ;;
        '--prefix frontend run build')
          [[ ! -e fail.build ]] || exit 137
          if [[ -e child.oom ]]; then echo 'oom_kill 1' > "$IN_SCOPE/memory.events"; fi ;;
        *) exit 2 ;;
      esac
    elif [[ "$*" == *'run db:upgrade'* ]]; then
      [[ ! -e volume.missing && ! -e database.down && ! -e cutover.fail ]] || exit 24
      touch database.started
      if [[ " $* " == *' --deploy '* ]]; then
        "$REAL_PYTHON" -c 'import sys; sys.path.insert(0, "scripts"); import setup_console; setup_console.prepare()'
      fi
      [[ ! -e migration.fail ]] || exit 23
      touch migration.applied
    fi ;;
  uv)
    [[ "$*" == 'sync --project backend/knowledge --locked --no-dev' ]]
    mkdir -p backend/knowledge/.venv/bin
    ln -sf "$PWD/bin/driver" backend/knowledge/.venv/bin/python
    touch knowledge.installed ;;
  install) test -e knowledge.checked; cp .echo-console/echo-console.service installed.service ;;
  systemctl)
    case "$1" in
      stop) rm -f service.active ;;
      list-unit-files) if [[ -e other.enabled ]]; then echo 'other.service enabled'; fi ;;
      list-units) if [[ -e other.running ]]; then echo 'other.service loaded active running'; fi ;;
      show)
        case "$*" in
          *other.service) echo "WorkingDirectory=$PWD" ;;
          *LoadState*) if [[ -e installed.service ]]; then echo loaded; else echo not-found; fi ;;
          *WorkingDirectory*) echo "$PWD" ;;
          *Environment*) grep '^Environment=' installed.service ;;
          *) exit 2 ;;
        esac ;;
      start|restart) touch service.active ;;
      is-active) test -f service.active ;;
    esac ;;
  docker)
    case "$*" in
      'run --rm --network none '*)
        mkdir -p .echo-console/node/bin
        for tool in node npm; do ln -s "$PWD/bin/driver" ".echo-console/node/bin/$tool"; done ;;
      'image inspect pgvector/'*) test -e database.image ;;
      'pull pgvector/'*) touch database.image ;;
      *'--status running --services database') cat running.services ;;
    esac ;;
  curl)
    test -e service.active
    test -e migration.applied
    printf '%s\n' "${@: -1}" >> web.probes ;;
  python3)
    if [[ "$1 ${2:-}" == '-c import venv, ensurepip' && -f missing.ensurepip ]]; then exit 1; fi
    if [[ "$1 ${2:-}" == '-m venv' ]]; then
      mkdir -p .venv/bin
      ln -sf "$PWD/bin/driver" .venv/bin/python
    else
      exec "$REAL_PYTHON" "$@"
    fi ;;
  python)
    if [[ "$*" == '-m myproject_kb check' ]]; then
      test -e migration.applied && test -e knowledge.installed
      touch knowledge.checked
    fi ;;
esac
SH
chmod +x bin/driver
for name in sudo apt-get node npm uv install systemctl docker curl python3 sleep findmnt lsblk systemd-run; do
  ln -s "$PWD/bin/driver" "bin/$name"
done
expect_probes() {
  printf 'http://127.0.0.1:%s/healthz\nhttp://127.0.0.1:%s/\n' "$1" "$1" 9090 9090 | diff - <(tail -n 4 web.probes)
}
expect_limited_deploy() {
  [[ $(grep -c '^systemd-run --scope ' commands.log) == 3 ]]
  if (( EUID != 0 )); then
    [[ $(grep -c '^sudo -n systemd-run --scope ' commands.log) == 3 ]]
  elif grep -q '^sudo ' commands.log; then
    exit 1
  fi
  [[ $(grep -Fxc 'npm --prefix frontend ci --include=dev' commands.log) == 1 ]]
  [[ $(grep -Fxc 'npm --prefix frontend run build' commands.log) == 1 ]]
  if grep -Eq 'fixture-private-value|GOMAXPROCS|CPUQuota|MemoryMax|IOReadBandwidthMax' installed.service; then exit 1; fi
  if grep -Fq fixture-private-value commands.log; then exit 1; fi
  test ! -e .echo-console/deploy.pending
  test -e service.active
  expect_probes 8888
}
set_fixture_port() {
  "$REAL_PYTHON" -c 'import json, sys; from pathlib import Path
path = Path(".echo-console/settings.json")
settings = json.loads(path.read_text(encoding="utf-8"))
settings["port"] = int(sys.argv[1])
path.write_text(json.dumps(settings, indent=2), encoding="utf-8")' "$1"
}
if bash start.sh; then exit 1; fi
test ! -e .echo-console
if bash start.sh --invalid; then exit 1; fi
if bash start.sh --deploy; then exit 1; fi
test ! -e database.started
printf 'database\n' > running.services
touch missing.ensurepip fail.build
if bash start.sh --deploy --initialize > first.failure 2>&1; then exit 1; fi
grep -F '启动失败（构建前端，退出码 137）' first.failure
grep -F '确认仍是空环境且尚未创建数据库卷时重新执行 bash start.sh --deploy --initialize' first.failure
test ! -e database.started
test -e .echo-console/deploy.pending
database_image=$(python3 scripts/setup_console.py --database-image)
grep -Fx "docker pull $database_image" commands.log
test "$(grep -Fxc "docker pull $database_image" commands.log)" -eq 1
test ! -e missing.ensurepip
rm fail.build
: > commands.log
bash start.sh --deploy --initialize
expect_limited_deploy
grep -Fx 'npm --prefix backend run db:upgrade -- --deploy --initialize' commands.log
test -e installed.service
python3 -c 'import json; assert json.load(open(".echo-console/settings.json"))["port"] == 8888'
python3 -c 'import json; assert list(json.load(open(".echo-console/compose.json"))["services"]) == ["database"]'
cp .echo-console/settings.json original.json
test ! -e .echo-console/admin-password.txt
expect_conflict() {
  local first
  first=$(wc -l < commands.log)
  if bash start.sh "$@" 2> conflict.log; then exit 1; fi
  grep -Eq 'ECHO_CONSOLE_DIR|other.service' conflict.log
  tail -n "+$((first + 1))" commands.log > conflict.commands
  if grep -Eq '^(npm |docker |apt-get |uv |systemctl (stop|start|restart|enable|daemon-reload))' conflict.commands; then exit 1; fi
  test -e service.active && test ! -e .echo-console/deploy.pending
  cmp original.json .echo-console/settings.json
}
mkdir alternate
cp .echo-console/{settings,compose}.json alternate/
ECHO_CONSOLE_DIR="$PWD/alternate" expect_conflict
ECHO_CONSOLE_DIR="$PWD/alternate" expect_conflict --deploy
test ! -e alternate/start.lock
ECHO_CONSOLE_DIR="$PWD/missing" expect_conflict --deploy --initialize
test ! -e missing
for flag in other.enabled other.running; do
  touch "$flag"
  expect_conflict
  expect_conflict --deploy
  rm "$flag"
done
if grep -Fq "docker pull $database_image" commands.log; then exit 1; fi
mkdir -p frontend/node_modules frontend/dist "$npm_config_cache/_cacache"
faults=(denied.scope missing.disk mixed.disk missing.cpu missing.memory missing.io bad.swap)
if (( EUID != 0 )); then faults+=(denied.sudo); fi
for fault in "${faults[@]}"; do
  : > commands.log
  touch "$fault"
  rc=0
  bash start.sh --deploy > preflight.log 2>&1 || rc=$?
  (( rc != 0 ))
  if [[ $fault == denied.scope ]]; then [[ $rc == 76 ]]; fi
  if [[ $fault == denied.sudo ]]; then
    [[ $rc == 77 ]]
    grep -Fq 'sudo' preflight.log
    if grep -q '^systemd-run ' commands.log; then exit 1; fi
  fi
  if grep -Fq fixture-private-value preflight.log commands.log; then exit 1; fi
  grep -F '前端资源限制预检' preflight.log
  if [[ $fault == mixed.disk ]]; then grep -F '无法识别 frontend/dist 的全部底层磁盘' preflight.log; fi
  if grep -Fq -- '--initialize' preflight.log; then exit 1; fi
  if grep -Eq 'systemctl (stop|restart)|^npm .* (ci|run) ' commands.log; then exit 1; fi
  test -e service.active
  test ! -e .echo-console/deploy.pending
  rm "$fault"
done
expect_stage_failure() {
  local fault=$1 stage=$2 status=$3 builds=$4 rc=0
  : > commands.log
  touch "$fault"
  bash start.sh --deploy > failed.stage 2>&1 || rc=$?
  [[ $rc == "$status" ]]
  grep -F "启动失败（$stage，退出码 $status）" failed.stage
  grep -Fq '修复后可重新执行 bash start.sh --deploy。' failed.stage
  if grep -Fq -- '--initialize' failed.stage; then exit 1; fi
  if grep -Fq fixture-private-value failed.stage; then exit 1; fi
  [[ $(grep -c '^npm --prefix frontend ci ' commands.log) == 1 ]]
  [[ $(grep -c '^npm --prefix frontend run build' commands.log) == "$builds" ]]
  test -e .echo-console/deploy.pending
  test ! -e service.active
  if bash start.sh; then exit 1; fi
  if grep -Eq 'db:upgrade|systemctl (start|restart)' commands.log; then exit 1; fi
  rm "$fault"
}
expect_stage_failure fail.ci 安装前端依赖 32 0
if (( EUID != 0 )); then expect_stage_failure expired.sudo 构建前端 78 0; fi
expect_stage_failure fail.build 构建前端 137 1
expect_stage_failure lost.limit 构建前端 1 0
expect_stage_failure child.oom 构建前端 1 1
: > commands.log
: > web.probes
touch no.swap
bash start.sh --deploy
rm no.swap
expect_limited_deploy
if grep -Fq "docker pull $database_image" commands.log; then exit 1; fi
cmp original.json .echo-console/settings.json
test ! -e .echo-console/admin-password.txt
set_fixture_port 8080
"$REAL_PYTHON" -c 'import json; from pathlib import Path
path = Path(".echo-console/settings.json")
path.write_text(json.dumps({**json.loads(path.read_text()), "webChatPort": None}))'
cp .echo-console/settings.json legacy.json
rm -f service.active
: > commands.log
bash start.sh
expect_probes 8888
bash start.sh
expect_probes 8888
test -e service.active
deploy_only='npm --prefix .* (ci|run build)|uv |node|apt-get|python |install |python3 -m venv'
deploy_only+='|systemctl (stop|restart|enable|daemon-reload)|docker (image|load|pull)'
if grep -Eq "^($deploy_only|systemd-run |lsblk |findmnt |npm --prefix frontend )" commands.log; then
  echo 'Daily startup invoked a deployment command' >&2
  exit 1
fi
cmp legacy.json .echo-console/settings.json
set_fixture_port 8210
cp .echo-console/settings.json custom.json
bash start.sh
expect_probes 8210
cmp custom.json .echo-console/settings.json
test ! -e .echo-console/admin-password.txt
rm service.active
touch volume.missing
if bash start.sh; then exit 1; fi
test ! -e service.active
rm volume.missing
: > running.services
if bash start.sh 2> failed.probe; then exit 1; fi
grep -F '数据库容器未运行' failed.probe
rm service.active
touch database.down
if bash start.sh; then exit 1; fi
test ! -e service.active
rm database.down
rm -f migration.applied database.started
: > commands.log
touch migration.fail
if bash start.sh; then echo 'Expected daily migration failure' >&2; exit 1; fi
test -e database.started
if grep -Eq 'systemctl start|up -d --no-deps' commands.log; then exit 1; fi
test ! -e service.active
rm migration.fail
printf 'database\n' > running.services
bash start.sh
test -e service.active
rm migration.applied
touch cutover.fail
if bash start.sh --deploy; then echo 'Expected cutover failure' >&2; exit 1; fi
test ! -e migration.applied
rm cutover.fail
touch migration.fail
if bash start.sh --deploy; then echo 'Expected migration failure' >&2; exit 1; fi
test ! -e service.active
if bash start.sh; then exit 1; fi
test ! -e service.active
rm migration.fail
bash start.sh --deploy
test -e service.active
echo 'PASS: first deployment, repeated daily startup, database timeout, migration failure and recovery'
