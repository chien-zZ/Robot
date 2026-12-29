#!/usr/bin/env bash
# Run in Linux. Docker, the service manager and package installers use an isolated fixture.
set -euo pipefail
project=$(cd "$(dirname "$0")/../.." && pwd)
fixture=$(mktemp -d)
trap 'rm -rf -- "$fixture"' EXIT
cd "$fixture"
mkdir -p scripts bin backend/console-db
cp "$project/backend/console-db/database-name.json" backend/console-db/
cp "$project/backend/console-ports.json" backend/
cp "$project/start.sh" .
cp "$project/scripts/"{prepare_console.sh,console_runtime.sh,setup_console.py} scripts/
export REAL_PYTHON=$(command -v python3)
export PATH="$PWD/bin:$PATH"
cat > bin/driver <<'SH'
#!/usr/bin/env bash
set -eu
printf '%s %s\n' "$(basename "$0")" "$*" >> commands.log
case "$(basename "$0")" in
  sudo) exec "$@" ;;
  apt-get)
    if [[ "$1" == install ]]; then
      expected=$("$REAL_PYTHON" -c 'import sys; print(f"python{sys.version_info.major}.{sys.version_info.minor}-venv")')
      [[ "$*" == "install -y $expected" ]]
      rm missing.ensurepip
    fi ;;
  sleep|node) exit 0 ;;
  npm)
    if [[ "$*" == *'run db:upgrade'* ]]; then
      [[ ! -e volume.missing && ! -e database.down && ! -e cutover.fail ]] || exit 24
      touch database.started
      if [[ "$*" == *'--deploy' ]]; then "$REAL_PYTHON" scripts/setup_console.py; fi
      [[ ! -e migration.fail ]] || exit 23
      touch migration.applied
    fi ;;
  uv)
    [[ "$*" == 'sync --project backend/knowledge --locked --no-dev' ]]
    mkdir -p backend/knowledge/.venv/bin
    ln -sf "$PWD/bin/driver" backend/knowledge/.venv/bin/python
    touch knowledge.installed ;;
  install) test -e knowledge.checked; cp .qq-console/qq-console.service installed.service ;;
  systemctl)
    case "$1" in
      stop) rm -f service.active ;;
      show) if [[ -e installed.service ]]; then echo "$PWD"; fi ;;
      start|restart) touch service.active ;;
      is-active) test -f service.active ;;
    esac ;;
  docker)
    case "$*" in
      'image inspect pgvector/'*) test -e database.image ;;
      'pull pgvector/'*) touch database.image ;;
      'image inspect '*--format*) sed -n 's/^expected=//p' scripts/prepare_console.sh ;;
      *'--status running --services') cat running.services ;;
      *'config --services')
        "$REAL_PYTHON" -c 'import json; print(*json.load(open(".qq-console/compose.json"))["services"], sep="\n")' ;;
      *'up -d --no-deps '*) test -e migration.applied; touch qq.started ;;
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
for name in sudo apt-get node npm uv install systemctl docker curl python3 sleep; do ln -s driver "bin/$name"; done
expect_probes() {
  printf 'http://127.0.0.1:%s/healthz\nhttp://127.0.0.1:%s/\n' "$1" "$1" | diff - <(tail -n 2 web.probes)
}
set_fixture_port() {
  "$REAL_PYTHON" -c 'import json, sys; from pathlib import Path
path = Path(".qq-console/settings.json")
settings = json.loads(path.read_text(encoding="utf-8"))
settings["port"] = int(sys.argv[1])
path.write_text(json.dumps(settings, indent=2), encoding="utf-8")' "$1"
}
if bash start.sh; then exit 1; fi
test ! -e .qq-console
if bash start.sh --invalid; then exit 1; fi
printf 'database\n' > running.services
touch missing.ensurepip
bash start.sh --deploy
database_image=$(python3 scripts/setup_console.py --database-image)
grep -Fx "docker pull $database_image" commands.log
test ! -e missing.ensurepip
test -e installed.service
test -e service.active
expect_probes 8888
python3 -c 'import json; assert json.load(open(".qq-console/settings.json"))["port"] == 8888'
python3 -c 'import json; assert list(json.load(open(".qq-console/compose.json"))["services"]) == ["database"]'
cp .qq-console/settings.json original.json
test ! -e .qq-console/admin-password.txt
bash start.sh --deploy
test "$(grep -Fxc "docker pull $database_image" commands.log)" -eq 1
cmp original.json .qq-console/settings.json
test ! -e .qq-console/admin-password.txt
set_fixture_port 8080
cp .qq-console/settings.json legacy.json
"$REAL_PYTHON" - <<'PY'
import json
from pathlib import Path
path = Path('.qq-console/compose.json')
config = json.loads(path.read_text())
config['services']['qq-01'] = {}
path.write_text(json.dumps(config))
PY
printf 'qq-01\n' >> running.services
rm -f service.active qq.started
: > commands.log
bash start.sh
expect_probes 8888
bash start.sh
expect_probes 8888
test -e service.active
deploy_only='npm --prefix .* (ci|run build)|uv |node|apt-get|python |install |python3 -m venv|systemctl (stop|restart|enable|daemon-reload)|docker (image|load|pull)'
if grep -Eq "^($deploy_only)" commands.log; then
  echo 'Daily startup invoked a deployment command' >&2
  exit 1
fi
cmp legacy.json .qq-console/settings.json
set_fixture_port 8210
cp .qq-console/settings.json custom.json
bash start.sh
expect_probes 8210
cmp custom.json .qq-console/settings.json
test ! -e .qq-console/admin-password.txt
rm service.active
touch volume.missing
rm qq.started
if bash start.sh; then exit 1; fi
test ! -e qq.started
test ! -e service.active
rm volume.missing
printf 'database\n' > running.services
if bash start.sh 2> failed.probe; then exit 1; fi
grep -F '容器 qq-01 未运行' failed.probe
rm service.active
touch database.down
if bash start.sh; then exit 1; fi
test ! -e service.active
rm database.down
rm -f migration.applied qq.started database.started
: > commands.log
touch migration.fail
if bash start.sh; then echo 'Expected daily migration failure' >&2; exit 1; fi
test -e database.started
if grep -Eq 'systemctl start|up -d --no-deps' commands.log; then exit 1; fi
test ! -e service.active && test ! -e qq.started
rm migration.fail
printf 'qq-01\n' >> running.services
bash start.sh
test -e service.active && test -e qq.started
rm migration.applied qq.started
touch cutover.fail
if bash start.sh --deploy; then echo 'Expected cutover failure' >&2; exit 1; fi
test ! -e migration.applied
rm cutover.fail
touch migration.fail
if bash start.sh --deploy; then echo 'Expected migration failure' >&2; exit 1; fi
test ! -e service.active
test ! -e qq.started
if bash start.sh; then exit 1; fi
test ! -e service.active
test ! -e qq.started
rm migration.fail
bash start.sh --deploy
test -e service.active
echo 'PASS: first deployment, repeated daily startup, database timeout, migration failure and recovery'
