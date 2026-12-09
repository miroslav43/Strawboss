#!/usr/bin/env bash
# ============================================================================
# strawboss-restore-test.sh — dovedește că backup-ul restic se poate RESTAURA (F22).
#
# Un backup netestat nu e un backup. Scriptul restaurează ultimul snapshot într-un
# director temporar din /tmp (fără uploads/apks, 3,4 GB regenerabile) și verifică:
#   - existența și dimensiunea nenulă a fișierelor critice (.env, service-account,
#     nginx/conf.d, certificatul din volumul letsencrypt, dump.rdb, uploads/)
#   - dump.rdb începe cu semnătura REDIS
#   - fullchain.pem se parsează cu openssl; service-account-ul e JSON valid
#   - uploads/: număr de fișiere comparabil cu cel live (informativ)
# NU scrie nimic în afara directorului temporar; la final îl șterge.
#
#   sudo ./scripts/backup/strawboss-restore-test.sh [--keep] [--snapshot ID]
#
# Rulat lunar de ops/systemd/strawboss-restore-test.timer. La eșec trimite email.
# Aceleași variabile ca strawboss-backup.sh (RESTIC_PASSWORD_FILE etc.).
# ============================================================================
set -uo pipefail

OPS_TAG="restore-test"
# shellcheck source=scripts/ops/_ops-lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../ops/_ops-lib.sh"

KEEP=0
SNAPSHOT="latest"
while [ $# -gt 0 ]; do
  case "$1" in
    --keep) KEEP=1 ;;
    --snapshot) SNAPSHOT="${2:?--snapshot cere un ID}"; shift ;;
    -h|--help) sed -n '2,19p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) ops_die "argument necunoscut: $1" 64 ;;
  esac
  shift
done

ops_have restic || { echo "restic nu e instalat: sudo apt-get install -y restic" >&2; exit 2; }
[ "$(id -u)" -eq 0 ] || ops_die "rulează ca root (sudo)" 2

REPO="$(ops_env_get RESTIC_REPOSITORY /srv/backups/restic)"
PWFILE="$(ops_env_get RESTIC_PASSWORD_FILE)"
[ -n "$PWFILE" ] && [ -s "$PWFILE" ] || ops_die "RESTIC_PASSWORD_FILE lipsește sau e gol (vezi strawboss-backup.sh)" 2
export RESTIC_REPOSITORY="$REPO" RESTIC_PASSWORD_FILE="$PWFILE"
export RESTIC_CACHE_DIR="${RESTIC_CACHE_DIR:-/var/cache/restic}"
HOST_LABEL="$(ops_env_get MONITOR_HOST_LABEL "$(hostname -s 2>/dev/null || echo vm)")"
STATUS_FILE="$(ops_env_get BACKUP_STATUS_FILE /srv/backups/.strawboss-backup.status)"

TARGET="$(mktemp -d /tmp/strawboss-restore-test.XXXXXX)" || ops_die "nu pot crea directorul temporar"
chmod 700 "$TARGET"
cleanup() { if [ "$KEEP" = "1" ]; then ops_log "păstrat: $TARGET"; else rm -rf "$TARGET"; fi; }
trap cleanup EXIT

FAILURES=""
check() { # DESCRIERE comandă...
  local desc="$1"; shift
  if "$@" >/dev/null 2>&1; then ops_log "OK    $desc"; else ops_log "FAIL  $desc"; FAILURES="$FAILURES; $desc"; fi
}

ops_log "restaurez snapshot-ul '$SNAPSHOT' în $TARGET (fără uploads/apks)"
if ! restic restore "$SNAPSHOT" --tag strawboss --target "$TARGET" --exclude '*/uploads/apks' >/dev/null; then
  FAILURES="restic restore a eșuat"
fi

R="$TARGET$STRAWBOSS_ROOT"       # restic păstrează căile absolute sub --target

if [ -z "$FAILURES" ]; then
  check ".env restaurat și nenul"                 test -s "$R/.env"
  check "nginx/conf.d restaurat (10-nortiauno)"    test -s "$R/nginx/conf.d/10-nortiauno.com.conf"
  check "uploads/ restaurat (cel puțin un fișier)" sh -c "find '$R/uploads' -type f ! -path '*/apks/*' | head -n 1 | grep -q ."

  sa="$(ls "$TARGET$STRAWBOSS_ROOT"/*firebase-adminsdk*.json 2>/dev/null | head -n 1)"
  if [ -n "$sa" ]; then
    if ops_have jq; then check "service-account Firebase e JSON valid" jq -e 'type == "object"' "$sa"; else check "service-account Firebase nenul" test -s "$sa"; fi
  else
    ops_log "INFO  nu există service-account în snapshot (poate nu era configurat)"
  fi

  rdb="$(find "$TARGET" -name dump.rdb -type f 2>/dev/null | head -n 1)"
  if [ -n "$rdb" ]; then
    check "dump.rdb are semnătura REDIS" sh -c "head -c 5 '$rdb' | grep -q '^REDIS'"
  else
    FAILURES="$FAILURES; dump.rdb lipsește din snapshot"
  fi

  fc="$(find "$TARGET" -path '*live/*' -name fullchain.pem 2>/dev/null | head -n 1)"
  if [ -n "$fc" ] && ops_have openssl; then
    check "certificatul letsencrypt se parsează" openssl x509 -in "$fc" -noout
  elif [ -z "$fc" ]; then
    FAILURES="$FAILURES; fullchain.pem lipsește din snapshot"
  fi

  live_n="$(find "$STRAWBOSS_ROOT/uploads" -type f ! -path '*/apks/*' 2>/dev/null | wc -l)"
  rest_n="$(find "$R/uploads" -type f ! -path '*/apks/*' 2>/dev/null | wc -l)"
  ops_log "INFO  fișiere uploads (fără apks): live=$live_n restaurat=$rest_n (diferența = fișiere create după backup)"
fi

FAILURES="${FAILURES#; }"
if [ -z "$FAILURES" ]; then
  ops_log "TEST DE RESTAURARE REUȘIT"
  # Adaugă data testului în fișierul de stare, fără a-i atinge statusul de backup.
  if [ -f "$STATUS_FILE" ]; then
    grep -v '^restore_test_ts=' "$STATUS_FILE" >"$STATUS_FILE.rt.$$" 2>/dev/null || true
    printf 'restore_test_ts=%s\n' "$(date +%s)" >>"$STATUS_FILE.rt.$$"
    chmod 0644 "$STATUS_FILE.rt.$$" && mv "$STATUS_FILE.rt.$$" "$STATUS_FILE"
  fi
  exit 0
fi

ops_log "TEST DE RESTAURARE EȘUAT: $FAILURES"
ops_send_mail "[StrawBoss][$HOST_LABEL] ALERTĂ: testul de restaurare a backup-ului a eșuat" \
  "$(printf 'Testul lunar de restaurare a eșuat.\n\nProbleme: %s\nOra (UTC): %s\n\nDiagnostic: sudo journalctl -u strawboss-restore-test.service -n 100\nUn backup care nu se poate restaura nu protejează nimic.\n' "$FAILURES" "$(date -u '+%Y-%m-%d %H:%M:%S')")" || true
exit 1
