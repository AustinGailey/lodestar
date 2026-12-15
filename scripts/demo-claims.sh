#!/usr/bin/env bash
# Two agents race for the same backlog item on a throwaway local bus. No GitHub, no accounts.
#
# The bus is normally the `lodestar-bus` branch of the repo's own remote. Here it is a bare git repository under
# .demo/, passed through LODESTAR_REMOTE, so nothing leaves this machine and your real remote is never touched.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

BUS="$PWD/.demo/bus.git"
rm -rf .demo
mkdir -p .demo
[ -f .lodestar/agent.json ] && cp .lodestar/agent.json .demo/agent.json.keep   # `hello` rewrites it; put yours back after
git init --quiet --bare "$BUS"
export LODESTAR_REMOTE="$BUS"

as() { local id="$1"; shift; LODESTAR_AGENT="$id" LODESTAR_ROLE=builder npx lodestar "$@"; }
say() { printf '\n\033[1m$ %s\033[0m\n' "$*"; }

say "two agents register"
as builder-a1 hello --role builder --id builder-a1 | head -1
as builder-b2 hello --role builder --id builder-b2 | head -1

say "both ask what to work on: the same ranked list"
ITEM=$(as builder-a1 next --any --limit 1 | awk 'NR==2 {print $1}')
as builder-a1 next --any --limit 3

say "builder-a1 claims $ITEM"
as builder-a1 claim "$ITEM" --note "starting now"

say "builder-b2 tries to claim the same item (refused: someone holds it)"
as builder-b2 claim "$ITEM" || true

say "so builder-b2 takes the next ready item instead"
as builder-b2 next --any --limit 1
OTHER=$(as builder-b2 next --any --limit 1 | awk 'NR==2 {print $1}')
as builder-b2 claim "$OTHER"

say "status: who is active, what is claimed"
as builder-a1 status

say "rank: the backlog by WSJF, with the CLAIM column filled from the bus"
as builder-a1 rank | head -8

say "builder-a1 finishes and releases; the item is free again"
as builder-a1 release "$ITEM"
as builder-a1 status | sed -n '/CLAIMS/,$p'

if [ -f .demo/agent.json.keep ]; then cp .demo/agent.json.keep .lodestar/agent.json; else rm -f .lodestar/agent.json; fi
rm -rf .demo
git update-ref -d refs/lodestar/lodestar-bus 2>/dev/null || true
git update-ref -d refs/lodestar/main 2>/dev/null || true
