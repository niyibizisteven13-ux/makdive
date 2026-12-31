#!/bin/sh
# One command to finish Makdive's set-up on the server from the Google client file:
#   sh scripts/finish-setup.sh /root/google.json
# It copies the Google client id and secret into .env (never printing the secret), opens email sign-up with the daily marking cap,
# deletes the file, then deploys and restarts. Safe to run again.
set -e
DIR="${MAKDIVE_DIR:-/opt/makdive}"
JSON="${1:-/root/google.json}"
ENV_FILE="$DIR/.env"

[ -f "$JSON" ] || { echo "Missing $JSON. Copy the Google file there first (step 2)."; exit 1; }
[ -f "$ENV_FILE" ] || { echo "Missing $ENV_FILE. Makdive is not set up in $DIR."; exit 1; }
# Google returns to this server's own public address, taken from its settings.
BASE=$(grep "^APP_BASE_URL=" "$ENV_FILE" | head -n 1 | cut -d= -f2- | sed 's#/*$##')
[ -n "$BASE" ] || { echo "APP_BASE_URL is not set in $ENV_FILE."; exit 1; }
CALLBACK="${GOOGLE_CALLBACK:-$BASE/api/auth/google/callback}"

python3 - "$JSON" "$ENV_FILE" "$CALLBACK" <<'PY'
import json, re, sys
path, env_path, callback = sys.argv[1:4]
d = json.load(open(path))
w = d.get('web') or d.get('installed') or {}
cid, sec = w.get('client_id'), w.get('client_secret')
if not (cid and sec):
    sys.exit('The file has no client_id or client_secret. Download the OAuth client JSON again.')
lines = [l for l in open(env_path).read().splitlines() if not re.match(r'^(GOOGLE_CLIENT_ID|GOOGLE_CLIENT_SECRET|GOOGLE_REDIRECT_URI)=', l)]
lines += ['GOOGLE_CLIENT_ID=' + cid, 'GOOGLE_CLIENT_SECRET=' + sec, 'GOOGLE_REDIRECT_URI=' + callback]
open(env_path, 'w').write('\n'.join(lines) + '\n')
print('Google client saved (id ' + cid[:14] + '...).')
if callback not in (w.get('redirect_uris') or []):
    print('WARNING: Google does not list this redirect address yet. Add it in the Google console, or Google sign-in will fail:')
    print('  ' + callback)
PY

shred -u "$JSON" 2>/dev/null || rm -f "$JSON"
chmod 600 "$ENV_FILE"

set_kv() { if grep -q "^$1=" "$ENV_FILE"; then sed -i "s#^$1=.*#$1=$2#" "$ENV_FILE"; else echo "$1=$2" >> "$ENV_FILE"; fi; }
set_kv ALLOW_PUBLIC_SIGNUP true
set_kv MARKING_DAILY_SCRIPTS 100
echo "Email sign-up is open, with a cap of 100 scripts per account per day."

[ -n "$SKIP_DEPLOY" ] && { echo "Skipped the deploy."; exit 0; }
echo "Deploying (about a minute)..."
LOG=/root/deploy-makdive.log
nohup /root/deploy-makdive.sh > "$LOG" 2>&1 &
i=0
while [ $i -lt 90 ]; do
  grep -q DEPLOY_OK "$LOG" && break
  grep -qE "npm ERR|Error:|error TS" "$LOG" && { echo "The deploy failed. Last lines:"; tail -n 12 "$LOG"; exit 1; }
  sleep 3; i=$((i + 1))
done
grep -q DEPLOY_OK "$LOG" || { echo "Still running. Check: tail -n 20 $LOG"; exit 1; }
sleep 3
echo "Service: $(systemctl is-active makdive)"
echo "Health:  $(curl -s http://127.0.0.1:3100/api/health)"
echo "Sign-in: $(curl -s http://127.0.0.1:3100/api/auth/providers)"
echo "Done. Open $BASE/login"
