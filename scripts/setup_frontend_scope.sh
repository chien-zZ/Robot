#!/usr/bin/env bash
# Executed inside each transient scope. A successful systemd request alone
# does not guarantee that the kernel applied every controller setting.
set -euo pipefail
scope=$1
caller=$2
read -ra disks <<< "$3"
shift 3

fail() {
  printf '前端资源限制检查失败（%s）：%s。\n' "$scope" "$1" >&2
  exit 1
}

[[ $EUID == "$caller" ]] || fail '执行用户发生变化'
group=$(sed -n 's/^0:://p' /proc/self/cgroup)
[[ $group == /*/"$scope" ]] || fail '未进入指定的 cgroup v2 scope'
base=/sys/fs/cgroup$group
read -r quota period < "$base/cpu.max" || fail '无法读取 cpu.max'
[[ $quota =~ ^[1-9][0-9]*$ && $period =~ ^[1-9][0-9]*$ ]] &&
  (( quota * 4 == period * 3 )) || fail 'cpu.max 未限制为 0.75 核'
grep -Fxq 805306368 "$base/memory.high" || fail 'memory.high 未设为 768 MiB'
grep -Fxq 1073741824 "$base/memory.max" || fail 'memory.max 未设为 1 GiB'
if [[ -e $base/memory.swap.max ]]; then
  grep -Fxq 0 "$base/memory.swap.max" || fail 'memory.swap.max 未禁用交换'
else
  echo '当前内核未提供 memory.swap.max，无法单独禁用前端交换。' >&2
fi

for disk in "${disks[@]}"; do
  awk -v disk="$disk" '
    $1 == disk {
      for (i = 2; i <= NF; ++i) {
        if ($i == "rbps=20000000") reads = 1
        if ($i == "wbps=10000000") writes = 1
      }
    }
    END { exit !(reads && writes) }
  ' "$base/io.max" || fail "设备 $disk 的 io.max 读写限速未生效"
done

grep -Fxq 'oom_kill 0' "$base/memory.events" || fail '无法确认 memory.events 初始状态'
if (( $# )); then
  GOMAXPROCS=1 "$@"
  # A killed optional child may leave npm itself reporting success.
  grep -Fxq 'oom_kill 0' "$base/memory.events" || fail '请检查 memory.events，前端进程可能因内存不足被终止'
fi
