#!/usr/bin/env bash
# P8 local container checks (Step 3). Needs docker + node 22 + bash (Git Bash on Windows).
#
#   tools/p8/container-check.sh [image=tx-01-twin:p8] [cpus=] [memory=] [port=3000] [overrunSec=120]
#
#   cpus/memory empty → unconstrained; e.g. `tools/p8/container-check.sh tx-01-twin:p8 0.1 512m 3100`
#   for the Render-free emulation. overrunSec=0 skips the ×60 / ×3600 overrun phases.
#   Extra docker run args (e.g. -e NODE_OPTIONS=...) go in $DOCKER_ARGS; a replacement command
#   (e.g. node --single-threaded-gc apps/server/dist/main.js) in $CMD_OVERRIDE.
set -u
IMAGE=${1:-tx-01-twin:p8}; CPUS=${2:-}; MEM=${3:-}; PORT=${4:-3000}; OVERRUN_SEC=${5:-120}
HERE=$(cd "$(dirname "$0")" && { pwd -W 2>/dev/null || pwd; })
CHECK="node $HERE/twin-check.mjs"
BASE=http://localhost:$PORT
NAME=twin-check-$PORT
LIMITS=()
[ -n "$CPUS" ] && LIMITS+=(--cpus="$CPUS")
[ -n "$MEM" ] && LIMITS+=(--memory="$MEM")
fail=0

docker rm -f "$NAME" >/dev/null 2>&1
echo "== image $IMAGE ($(docker image inspect -f '{{.Size}}' "$IMAGE" | awk '{printf "%.0f MB", $1/1e6}')), limits: ${LIMITS[*]:-none} ${DOCKER_ARGS:-}"
t0=$(node -e 'console.log(Date.now())')
# shellcheck disable=SC2086
docker run -d --name "$NAME" "${LIMITS[@]}" -p "$PORT:3000" ${DOCKER_ARGS:-} "$IMAGE" ${CMD_OVERRIDE:-} >/dev/null || exit 1
$CHECK wait "$BASE" 900 || fail=1
t1=$(node -e 'console.log(Date.now())')
echo "info  docker run → /healthz 200: $((t1 - t0)) ms"
docker logs "$NAME" 2>&1 | grep -oE '"(seed_ms|msg)":("[^"]*"|[0-9]+)' | paste -sd' ' | cut -c1-300

$CHECK smoke "$BASE" || fail=1

hwm() { docker exec "$NAME" sh -c "grep -E 'VmHWM' /proc/1/status | tr -s ' \t' ' '"; }
if [ "$OVERRUN_SEC" != 0 ]; then
  $CHECK overruns "$BASE" 60 "$OVERRUN_SEC"
  $CHECK overruns "$BASE" 3600 "$OVERRUN_SEC"
  $CHECK overruns "$BASE" 60 1 >/dev/null
fi
echo "info  peak RSS $(hwm); $(docker stats --no-stream --format 'mem {{.MemUsage}} cpu {{.CPUPerc}}' "$NAME")"

st=$(node -e 'console.log(Date.now())')
docker stop -t 10 "$NAME" >/dev/null
en=$(node -e 'console.log(Date.now())')
code=$(docker inspect -f '{{.State.ExitCode}}' "$NAME")
if [ "$code" = 0 ] && [ $((en - st)) -lt 10000 ]; then r=PASS; else r=FAIL; fail=1; fi
echo "$r  docker stop: exit $code in $((en - st)) ms (SIGTERM handled; 137 = killed after timeout)"
docker logs --tail 2 "$NAME" 2>&1 | cut -c1-200
docker rm "$NAME" >/dev/null
exit $fail
