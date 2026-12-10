#!/usr/bin/env bash
# Runs one Playwright e2e spec against its own fresh Bun server, the same way locally and in CI.
#
#   scripts/e2e-one.sh e2e/votes.spec.ts [extra playwright args...]
#   scripts/e2e-one.sh --browsers e2e/votes.spec.ts    # print the browsers the spec needs
#
# A spec says what it needs in header comments (both optional):
#   // e2e-server: nopass              server runs without HOST_PASSPHRASE (default: pass)
#   // e2e-browsers: chromium firefox  browsers to install for it (default: chromium)
#
# "pass" starts the server with HOST_PASSPHRASE=streamroom-test-only and passes it to the spec as
# E2E_HOST_PASSPHRASE. "nopass" leaves both unset, so room creation is open and the spec never logs in,
# which keeps login-heavy specs under the server's limit of 8 host logins a minute.
#
# Needs a built app (pnpm build). E2E_PORT picks the port (default 8099).
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
passphrase="streamroom-test-only"

marker() { # marker <spec> <key> <default>
  local value
  value="$(sed -n "s|^// $2: *||p" "$1" | head -n 1)"
  echo "${value:-$3}"
}

browsers_only=false
if [[ "${1:-}" == "--browsers" ]]; then browsers_only=true; shift; fi
spec="${1:?usage: scripts/e2e-one.sh [--browsers] e2e/<name>.spec.ts [playwright args...]}"
shift
[[ -f "$root/$spec" ]] || { echo "e2e-one: no such spec: $spec" >&2; exit 2; }

browsers="$(marker "$root/$spec" e2e-browsers chromium)"
for browser in $browsers; do
  case "$browser" in chromium | firefox | webkit) ;; *) echo "e2e-one: $spec: unknown browser '$browser' in e2e-browsers" >&2; exit 2 ;; esac
done
if $browsers_only; then echo "$browsers"; exit 0; fi

mode="$(marker "$root/$spec" e2e-server pass)"
case "$mode" in pass | nopass) ;; *) echo "e2e-one: $spec: e2e-server must be pass or nopass, not '$mode'" >&2; exit 2 ;; esac

[[ -f "$root/dist/web/index.html" ]] || { echo "e2e-one: dist/web is missing; run pnpm build first" >&2; exit 2; }

port="${E2E_PORT:-8099}"
base="http://127.0.0.1:$port"
if curl -s -o /dev/null "$base/healthz"; then
  echo "e2e-one: something already listens on port $port; stop it or set E2E_PORT" >&2
  exit 2
fi

# The server runs from a scratch directory so Bun doesn't load the repo's .env, and keeps its rooms there.
scratch="$(mktemp -d)"
server_pid=""
trap 'if [[ -n "$server_pid" ]]; then kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; fi; rm -rf "$scratch"' EXIT

server_env=(PORT="$port" HOST=127.0.0.1 ROOMS_FILE="$scratch/rooms.json" PUBLIC_DIR="$root/dist/web" TURN_SECRET="")
spec_env=(E2E_BASE_URL="$base")
if [[ "$mode" == pass ]]; then
  server_env+=(HOST_PASSPHRASE="$passphrase")
  spec_env+=(E2E_HOST_PASSPHRASE="$passphrase")
fi

(cd "$scratch" && exec env -u HOST_PASSPHRASE -u E2E_HOST_PASSPHRASE "${server_env[@]}" bun "$root/src/server/main.ts") >"$scratch/server.log" 2>&1 &
server_pid=$!

for _ in $(seq 1 60); do
  curl -sf "$base/healthz" >/dev/null && break
  kill -0 "$server_pid" 2>/dev/null || break
  sleep 0.5
done
if ! curl -sf "$base/healthz" >/dev/null; then
  echo "e2e-one: the server didn't come up on $base" >&2
  cat "$scratch/server.log" >&2
  exit 1
fi

echo "e2e-one: $spec (server: $mode, browsers: $browsers, $base)"
status=0
(cd "$root" && env -u E2E_HOST_PASSPHRASE "${spec_env[@]}" pnpm exec playwright test "$spec" "$@") || status=$?

# Keep the server's log next to Playwright's output so a CI artifact carries both.
mkdir -p "$root/test-results"
cp "$scratch/server.log" "$root/test-results/server-$(basename "$spec" .spec.ts).log"
if [[ $status -ne 0 ]]; then
  echo "e2e-one: $spec failed (exit $status); last server log lines:" >&2
  tail -n 40 "$scratch/server.log" >&2
fi
exit "$status"
