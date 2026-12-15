#!/usr/bin/env bash
# Auto-deploy the e-commence backend on the VPS.
#
# This is the reference copy. The authoritative runner is installed on the VPS at
#   /home/iheb/ecommence-backend-deploy.sh
# and invoked every minute by iheb's crontab:
#   * * * * * /home/iheb/ecommence-backend-deploy.sh >> /home/iheb/ecommence-deploy.log 2>&1
# If you edit this file and want it live, copy it over that path again (keep LF line endings).
#
# What it does each run: fetch origin/main; if there is a new commit, fast-forward,
# run `npm install` only when dependency manifests changed, `pm2 restart ecommence-api`
# (AUTO_MIGRATE applies db/*.sql on boot), then health-check and roll back to the
# previous commit if the new build does not return 200.
set -uo pipefail
export PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export HOME=/home/iheb
export GIT_TERMINAL_PROMPT=0            # never hang waiting for credentials
REPO=/var/www/backend_ecommence
APP=ecommence-api
BRANCH=main
HEALTH=https://apinode.e-commence.shop/health
log(){ printf '%s %s\n' "$(date -u +%FT%TZ)" "$*"; }

cd "$REPO" 2>/dev/null || { log "ERROR: repo $REPO missing"; exit 1; }
exec 9>/tmp/ecommence-deploy.lock; flock -n 9 || exit 0   # a run is already in progress

git fetch --quiet origin "$BRANCH" 2>/dev/null || { log "fetch failed"; exit 0; }
PREV=$(git rev-parse HEAD)
REMOTE=$(git rev-parse "origin/$BRANCH")
[ "$PREV" = "$REMOTE" ] && exit 0                         # nothing new — stay quiet

log "new commit ${REMOTE:0:8} (was ${PREV:0:8}) — deploying"
if ! git merge --ff-only "origin/$BRANCH" >/dev/null 2>&1; then
  log "ff-only merge failed (local history diverged) — manual fix needed"; exit 1
fi

if ! git diff --quiet "$PREV" HEAD -- package.json package-lock.json bun.lock 2>/dev/null; then
  log "dependency manifests changed — npm install"
  npm install --no-audit --no-fund >/dev/null 2>&1 || log "npm install reported errors"
fi

log "restarting $APP (AUTO_MIGRATE applies db/*.sql on boot)"
pm2 restart "$APP" --update-env >/dev/null 2>&1

ok=0
for _ in $(seq 1 10); do
  sleep 3
  [ "$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$HEALTH" 2>/dev/null)" = 200 ] && { ok=1; break; }
done

if [ "$ok" = 1 ]; then
  log "deploy OK -> $(git rev-parse --short HEAD); health 200"
else
  log "HEALTH CHECK FAILED -> rolling back to ${PREV:0:8}"
  git reset --hard "$PREV" >/dev/null 2>&1
  pm2 restart "$APP" --update-env >/dev/null 2>&1
  sleep 5
  log "rollback done; health now $(curl -s -o /dev/null -m 5 -w '%{http_code}' "$HEALTH" 2>/dev/null)"
fi
