#!/bin/bash
#
# Deploy SpotiPi to the Raspberry Pi 5 (Docker, see Readme "Docker Setup").
#
#   ./scripts/deploy_docker.sh           update the clone on the Pi, rebuild, wait until healthy
#   ./scripts/deploy_docker.sh --check   only show what a deploy would bring, change nothing
#
# Deploys what is pushed to the branch the Pi tracks, never the local working tree. The Pi's
# config, cache and secrets live in the git-ignored data/ directory and are not touched.
# Tracked on purpose: a git-ignored copy per machine is how a stale script wiped the alarm twice.
#
# Overrides: SPOTIPI_PI_HOST (default pi@pi5.local), SPOTIPI_PI_PATH (default /home/pi/apps/spotipi)

set -euo pipefail

PI_HOST="${SPOTIPI_PI_HOST:-pi@pi5.local}"
PI_PATH="${SPOTIPI_PI_PATH:-/home/pi/apps/spotipi}"
MODE="deploy"

case "${1:-}" in
  "") ;;
  --check) MODE="check" ;;
  *) echo "Usage: $0 [--check]" >&2; exit 2 ;;
esac

cd "$(dirname "${BASH_SOURCE[0]}")/.."
if [ -n "$(git status --porcelain)" ]; then
  echo "⚠️  Uncommitted local changes are not part of the deploy."
fi
if [ -n "$(git log '@{u}..' --oneline 2>/dev/null)" ]; then
  echo "⚠️  Unpushed local commits are not part of the deploy."
fi

echo "🌐 $PI_HOST:$PI_PATH ($MODE)"

# stdin carries the script, so every remote command that might read stdin gets </dev/null.
ssh -o ConnectTimeout=10 "$PI_HOST" "bash -s -- $(printf '%q %q' "$PI_PATH" "$MODE")" <<'REMOTE'
set -euo pipefail
cd "$1"
mode="$2"

running_version() {
  docker exec spotipi python -c 'import json, urllib.request
print(json.load(urllib.request.urlopen("http://127.0.0.1:5000/healthz", timeout=3))["data"]["version"])' \
    </dev/null 2>/dev/null || true
}

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
  echo "❌ The clone on the Pi has local changes, not touching it:" >&2
  git status --short --untracked-files=no >&2
  exit 1
fi

# Last commit that was deployed successfully. HEAD is only the fallback for the first run: after a
# failed deploy it already points at the broken commit.
before="$(git rev-parse --short --verify --quiet refs/deployed/last || git rev-parse --short HEAD)"

fail() {
  echo "❌ $1" >&2
  echo "💡 Back to the last good state: cd $PWD && git reset --hard $before && docker compose up -d --build" >&2
  exit 1
}

echo "📦 Running: $(running_version) (last good commit $before)"
git fetch --quiet </dev/null
echo "📥 Pending commits:"
git log --format='   %h %s' "$before..@{u}"

if [ "$mode" = "check" ]; then
  exit 0
fi

git update-ref refs/deployed/last "$before"  # remember it even if this very first run fails
git merge --ff-only --quiet '@{u}'
docker compose up -d --build --quiet-pull </dev/null || fail "Build or start failed."

expected="$(sed -n 's/^VERSION = "\(.*\)"$/\1/p' src/version.py)"
deadline=$((SECONDS + 90))
while [ $SECONDS -lt $deadline ]; do
  if [ -n "$expected" ] && [ "$(running_version)" = "$expected" ]; then
    git update-ref refs/deployed/last HEAD
    echo "✅ SpotiPi $expected is up"
    exit 0
  fi
  sleep 2
done

docker logs --tail 30 spotipi >&2 || true
fail "SpotiPi $expected did not answer within 90 s (last log lines above)."
REMOTE
