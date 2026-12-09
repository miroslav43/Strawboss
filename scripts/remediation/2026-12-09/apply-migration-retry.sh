#!/usr/bin/env bash
# scripts/remediation/2026-12-09/apply-migration-retry.sh
# Aplică O migrație cu psql și o reîncearcă DOAR la conflicte de lock.
#
# DE CE: 00102 ia lock-urile ACCESS EXCLUSIVE cu NOWAIT (review D1-M1), deci pe
# o bază cu trafic poate cădea instant cu 55P03 — fără să fi aplicat nimic
# (--single-transaction => totul se anulează). Reîncercarea după câteva secunde
# e exact ce trebuie. ORICE altă eroare oprește imediat (afișează stderr-ul psql).
#
# UTILIZARE
#   apply-migration-retry.sh <fișier.sql> [--tries N] [--sleep S] [--no-single-transaction] [--env-file PATH]
#   apply-migration-retry.sh supabase/migrations/00102_security_lockdown.sql
#   apply-migration-retry.sh supabase/migrations/00107_index_hygiene.sql --no-single-transaction
# Implicit: 20 de încercări la 3 s; psql -X -v ON_ERROR_STOP=1 --single-transaction -f <fișier>.
#
# Se reîncearcă (SQLSTATE citit din stderr, cu VERBOSITY=verbose):
#   55P03 lock_not_available  (NOWAIT, lock_timeout)
#   40P01 deadlock_detected
#   57014 query_canceled — DOAR când mesajul e despre lock timeout (nu
#         „user request" / statement timeout: acelea opresc).
# --no-single-transaction (ex. 00107, CONCURRENTLY): instrucțiunile reușite
#   înainte de eroare rămân aplicate; fișierul trebuie să fie idempotent.
# Dacă încercările se termină (ex. autovacuum lung pe audit_logs / users):
#   rulează noaptea sau mărește --tries; verifică pg_stat_activity.
#
# PAROLA: ca purge-audit-run.sh — DATABASE_URL e despărțit o dată în PGPASSWORD
# + URI fără parolă (_pg-env.sh); URL-ul nu e afișat niciodată.
# NOTĂ ledger (scripts/05-db.sh nou): o aplicare manuală NU scrie în
# public.schema_migrations; fișierele sunt idempotente, `db:migrate` le va
# reaplica o dată (no-op) și le va înregistra.
set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"

FILE=""
TRIES=20
SLEEP_S=3
SINGLE_TX=1
ENV_FILE="$REPO_ROOT/.env"

die()  { echo "apply-migration-retry: EROARE: $*" >&2; exit 1; }
info() { echo "apply-migration-retry: $*" >&2; }
usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }
is_uint() { [[ "${1:-}" =~ ^[0-9]+$ ]]; }

while [ $# -gt 0 ]; do
  case "$1" in
    --tries)                  TRIES="${2:-}"; shift ;;
    --sleep)                  SLEEP_S="${2:-}"; shift ;;
    --no-single-transaction)  SINGLE_TX=0 ;;
    --env-file)               ENV_FILE="${2:-}"; shift ;;
    -h|--help)                usage; exit 0 ;;
    -*)                       die "opțiune necunoscută: $1 (vezi --help)" ;;
    *)                        [ -z "$FILE" ] || die "un singur fișier, nu: $1"; FILE="$1" ;;
  esac
  shift
done

[ -n "$FILE" ] || { usage; exit 1; }
[ -f "$FILE" ] || die "nu există: $FILE"
is_uint "$TRIES" && [ "$TRIES" -ge 1 ] || die "--tries trebuie să fie >= 1"
is_uint "$SLEEP_S" || die "--sleep trebuie să fie un număr întreg >= 0"
command -v psql >/dev/null 2>&1 || die "psql nu e instalat"

if [ "$SINGLE_TX" -eq 1 ] && head -n 20 "$FILE" | grep -qE '^--[[:space:]]*strawboss:no-transaction'; then
  die "$FILE e marcat strawboss:no-transaction — rulează-l cu --no-single-transaction"
fi

# shellcheck source=_pg-env.sh
. "$SCRIPT_DIR/_pg-env.sh"
pg_env_load "$ENV_FILE" || die "nu pot pregăti conexiunea (vezi mesajul de mai sus)"

TX_ARGS=()
[ "$SINGLE_TX" -eq 1 ] && TX_ARGS=(--single-transaction)

ERRF="$(mktemp)"
trap 'rm -f "$ERRF"' EXIT
INTERRUPTED=0
trap 'INTERRUPTED=1' INT TERM

attempt=1
while :; do
  info "încercarea $attempt/$TRIES: $(basename "$FILE")$([ "$SINGLE_TX" -eq 1 ] && echo ' (--single-transaction)' || echo ' (fără tranzacție de ansamblu)')"
  set +e
  psql "$PG_URI" -X -v ON_ERROR_STOP=1 -v VERBOSITY=verbose "${TX_ARGS[@]}" -f "$FILE" 2>"$ERRF"
  rc=$?
  set -e

  if [ "$rc" -eq 0 ]; then
    cat "$ERRF" >&2          # NOTICE / WARNING ale migrației
    info "OK: $(basename "$FILE") aplicat (încercarea $attempt)."
    exit 0
  fi

  # SQLSTATE-ul erorii care a oprit fișierul (ON_ERROR_STOP => ultima linie ERROR).
  err_line="$(grep -E 'ERROR: +[0-9A-Z]{5}:' "$ERRF" | tail -n 1 || true)"
  state="$(printf '%s' "$err_line" | sed -nE 's/.*ERROR: +([0-9A-Z]{5}):.*/\1/p')"

  retry=0
  case "$state" in
    55P03|40P01) retry=1 ;;
    57014) printf '%s' "$err_line" | grep -qi 'lock timeout' && retry=1 ;;
  esac

  if [ "$retry" -eq 0 ] || [ "$INTERRUPTED" -eq 1 ]; then
    cat "$ERRF" >&2
    [ "$INTERRUPTED" -eq 1 ] && die "întrerupt (Ctrl-C) la încercarea $attempt"
    die "eroare care nu e un conflict de lock (SQLSTATE ${state:-necunoscut}, psql exit $rc) — oprit, fără reîncercare"
  fi

  if [ "$attempt" -ge "$TRIES" ]; then
    cat "$ERRF" >&2
    die "conflict de lock ($state) la toate cele $TRIES încercări — rulează mai târziu / mărește --tries"
  fi

  info "conflict de lock ($state), nimic aplicat$([ "$SINGLE_TX" -eq 1 ] || echo ' din instrucțiunea care a căzut'): ${err_line#*ERROR: }"
  info "reîncerc în $SLEEP_S s…"
  sleep "$SLEEP_S" || true
  [ "$INTERRUPTED" -eq 0 ] || die "întrerupt (Ctrl-C) înainte de încercarea $(( attempt + 1 ))"
  attempt=$(( attempt + 1 ))
done
