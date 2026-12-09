#!/usr/bin/env bash
# scripts/remediation/2026-12-09/purge-audit-run.sh
# Runner pentru purge-audit-sensitive-keys.sql (F12) cu protecție de disc.
#
# DE CE: UPDATE-ul pe audit_logs (~2 GB cu TOAST + indecși) scrie versiuni noi
# ale rândurilor — heap-ul poate crește ~1,4 GB și WAL-ul 2-4 GB dacă totul
# rulează dintr-o bucată, pe un disc cu cotă necunoscută. Runner-ul:
#   * împarte tabela în bucăți de N blocuri (-v start_block / -v stop_block);
#   * după fiecare bucată rulează VACUUM (ANALYZE) public.audit_logs, ca spațiul
#     eliberat de versiunile vechi să fie refolosit de bucata următoare;
#   * GARDA WAL (implicit ON, 1500 MB): WAL generat de la începutul sesiunii =
#     pg_wal_lsn_diff(pg_current_wal_lsn(), <LSN de start>) — nu cere niciun rol
#     special. Oprire când WAL-ul generat + cel mai mare WAL al unei bucăți ar
#     depăși limita. La --resume baza WAL se ia de la zero (WAL-ul vechi a fost
#     între timp reciclat/arhivat la checkpoint) — limita e „per ședință";
#   * GARDA DISC: oprire dacă pg_database_size a crescut cu mai mult de limită
#     (implicit +600 MB) față de începutul rulării — și nu pornește o bucată nouă
#     dacă creșterea curentă + cea mai mare creștere a unei bucăți ar depăși-o.
#     Baza de disc se PĂSTREAZĂ la --resume (creșterea heap-ului e permanentă);
#   * ține progresul într-un fișier de stare => se reia cu --resume.
#
# IMPLICIT DRY-RUN: rulează scriptul SQL în modul citire (numărători, mărimi,
# planul unui lot, verificarea RULE-urilor) și afișează planul pe bucăți.
# Nimic nu se modifică fără --apply.
#
# UTILIZARE
#   scripts/remediation/2026-12-09/purge-audit-run.sh                 # dry-run
#   scripts/remediation/2026-12-09/purge-audit-run.sh --apply         # rulare
#   scripts/remediation/2026-12-09/purge-audit-run.sh --apply --resume
# Opțiuni:
#   --chunk-blocks N       blocuri de 8 kB per bucată (implicit 20000 ≈ 156 MB heap)
#   --batch-blocks N       blocuri per lot/tranzacție în SQL (implicit 2000)
#   --sleep-ms N           pauză între loturi în SQL (implicit 500)
#   --pause-sec N          pauză între bucăți, după VACUUM (implicit 30)
#   --max-growth-mb N      oprire la creștere pg_database_size > N MB (implicit 600)
#   --max-wal-growth-mb N  oprire la WAL generat > N MB în ședință (implicit 1500;
#                          0 = dezactivat)
#   --start-block N        pornește de la blocul N (rulare nouă, bază nouă)
#   --resume               continuă din fișierul de stare
#   --env-file PATH        implicit <repo>/.env (citit fără să afișeze nimic)
#   --state-file PATH      implicit ~/.local/state/strawboss/purge-audit-run.state
#
# PAROLA: DATABASE_URL (din mediu sau .env) e despărțit O SINGURĂ DATĂ în
# PGPASSWORD + un URI fără parolă (_pg-env.sh) — `ps` / /proc/*/cmdline nu
# arată niciodată parola; URL-ul nu e afișat niciodată.
# NU rula în paralel cu 00102 / 00107 / delete-presence-noise-audit.sql.
# Ctrl-C: lotul curent se anulează (RULE-ul rămâne — vezi antetul SQL), starea
# e salvată din ultimul „resume with start_block=", apoi --resume.
set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SQL_FILE="$SCRIPT_DIR/purge-audit-sensitive-keys.sql"

APPLY=0
RESUME=0
START_BLOCK=""
CHUNK_BLOCKS=20000
BATCH_BLOCKS=2000
SLEEP_MS=500
PAUSE_SEC=30
MAX_GROWTH_MB=600
MAX_WAL_GROWTH_MB=1500
ENV_FILE="$REPO_ROOT/.env"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/strawboss"
STATE_FILE="$STATE_DIR/purge-audit-run.state"

die()  { echo "purge-audit-run: EROARE: $*" >&2; exit 1; }
info() { echo "purge-audit-run: $*"; }
usage() { sed -n '2,/^set -euo/p' "${BASH_SOURCE[0]}" | sed '$d' | sed 's/^# \{0,1\}//'; }

is_uint() { [[ "${1:-}" =~ ^[0-9]+$ ]]; }
is_lsn()  { [[ "${1:-}" =~ ^[0-9A-Fa-f]+/[0-9A-Fa-f]+$ ]]; }

while [ $# -gt 0 ]; do
  case "$1" in
    --apply)              APPLY=1 ;;
    --resume)             RESUME=1 ;;
    --start-block)        START_BLOCK="${2:-}"; shift ;;
    --chunk-blocks)       CHUNK_BLOCKS="${2:-}"; shift ;;
    --batch-blocks)       BATCH_BLOCKS="${2:-}"; shift ;;
    --sleep-ms)           SLEEP_MS="${2:-}"; shift ;;
    --pause-sec)          PAUSE_SEC="${2:-}"; shift ;;
    --max-growth-mb)      MAX_GROWTH_MB="${2:-}"; shift ;;
    --max-wal-growth-mb)  MAX_WAL_GROWTH_MB="${2:-}"; shift ;;
    --env-file)           ENV_FILE="${2:-}"; shift ;;
    --state-file)         STATE_FILE="${2:-}"; STATE_DIR="$(dirname "$STATE_FILE")"; shift ;;
    -h|--help)            usage; exit 0 ;;
    *)                    die "opțiune necunoscută: $1 (vezi --help)" ;;
  esac
  shift
done

for pair in "chunk-blocks:$CHUNK_BLOCKS" "batch-blocks:$BATCH_BLOCKS" "sleep-ms:$SLEEP_MS" \
            "pause-sec:$PAUSE_SEC" "max-growth-mb:$MAX_GROWTH_MB" "max-wal-growth-mb:$MAX_WAL_GROWTH_MB"; do
  is_uint "${pair#*:}" || die "--${pair%%:*} trebuie să fie un număr întreg >= 0"
done
[ "$CHUNK_BLOCKS" -ge 1 ] || die "--chunk-blocks trebuie să fie >= 1"
[ "$BATCH_BLOCKS" -ge 1 ] || die "--batch-blocks trebuie să fie >= 1"
[ "$MAX_GROWTH_MB" -ge 1 ] || die "--max-growth-mb trebuie să fie >= 1"
[ -z "$START_BLOCK" ] || is_uint "$START_BLOCK" || die "--start-block trebuie să fie un număr întreg >= 0"
[ "$RESUME" -eq 0 ] || [ -z "$START_BLOCK" ] || die "--resume și --start-block se exclud reciproc"
[ -f "$SQL_FILE" ] || die "lipsește $SQL_FILE"
command -v psql >/dev/null 2>&1 || die "psql nu e instalat"

# --- conexiune: PGPASSWORD + URI fără parolă (m4) ---------------------------
# shellcheck source=_pg-env.sh
. "$SCRIPT_DIR/_pg-env.sh"
pg_env_load "$ENV_FILE" || die "nu pot pregăti conexiunea (vezi mesajul de mai sus)"

# --- helpers SQL ------------------------------------------------------------
q() { psql "$PG_URI" -X -q -At -v ON_ERROR_STOP=1 -c "$1"; }
db_bytes()    { q "SELECT pg_database_size(current_database())"; }
heap_blocks() { q "SELECT pg_relation_size('public.audit_logs') / current_setting('block_size')::bigint"; }
wal_lsn()     { q "SELECT pg_current_wal_lsn()"; }
wal_since()   { q "SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), '$1'::pg_lsn)::bigint"; }  # $1 validat cu is_lsn
mb()          { echo $(( ${1:-0} / 1024 / 1024 )); }
rules_ok()    { [ "$(q "SELECT count(*) FROM pg_rules WHERE schemaname = 'public' AND tablename = 'audit_logs'
                       AND rulename IN ('audit_logs_no_update', 'audit_logs_no_delete')
                       AND definition ILIKE '%DO INSTEAD NOTHING%'" 2>/dev/null || echo 0)" = "2" ]; }

run_sql() {  # run_sql <log> <psql -v args...>
  local log="$1"; shift
  set +e
  psql "$PG_URI" -X -v ON_ERROR_STOP=1 "$@" -f "$SQL_FILE" 2>&1 | tee -i -a "$log"
  local rc=${PIPESTATUS[0]}
  set -e
  return "$rc"
}

save_state() {
  mkdir -p "$STATE_DIR"
  umask 077
  {
    echo "end_block=$END_BLOCK"
    echo "next_block=$NEXT_BLOCK"
    echo "base_db_bytes=$BASE_DB"
    echo "max_chunk_growth_bytes=$MAX_CHUNK_GROWTH"
    echo "max_chunk_wal_bytes=$MAX_CHUNK_WAL"
    echo "updated_at=$(date -Iseconds)"
  } > "$STATE_FILE.tmp"
  mv "$STATE_FILE.tmp" "$STATE_FILE"
}

load_state() {
  [ -f "$STATE_FILE" ] || die "nu există fișierul de stare $STATE_FILE (nimic de reluat)"
  local k v
  while IFS='=' read -r k v; do
    case "$k" in
      end_block)              END_BLOCK="$v" ;;
      next_block)             NEXT_BLOCK="$v" ;;
      base_db_bytes)          BASE_DB="$v" ;;
      max_chunk_growth_bytes) MAX_CHUNK_GROWTH="$v" ;;
      max_chunk_wal_bytes)    MAX_CHUNK_WAL="$v" ;;
    esac
  done < "$STATE_FILE"
  is_uint "${END_BLOCK:-}" && is_uint "${NEXT_BLOCK:-}" && is_uint "${BASE_DB:-}" \
    || die "fișier de stare invalid: $STATE_FILE"
  is_uint "${MAX_CHUNK_GROWTH:-}" || MAX_CHUNK_GROWTH=0
  is_uint "${MAX_CHUNK_WAL:-}" || MAX_CHUNK_WAL=0
}

INTERRUPTED=0
trap 'INTERRUPTED=1' INT TERM

mkdir -p "$STATE_DIR"
LOG="$STATE_DIR/purge-audit-run-$(date +%Y%m%d-%H%M%S).log"
info "log: $LOG"

# --- DRY-RUN ----------------------------------------------------------------
if [ "$APPLY" -eq 0 ]; then
  info "DRY-RUN (nimic nu se modifică) — rulez scriptul SQL în modul citire…"
  run_sql "$LOG" -v apply=0 || die "dry-run-ul SQL a eșuat (vezi mai sus / $LOG)"
  END_BLOCK="$(heap_blocks)"
  DB_NOW="$(db_bytes)"
  from=0
  if [ "$RESUME" -eq 1 ] && [ -f "$STATE_FILE" ]; then load_state; from="$NEXT_BLOCK"; fi
  if [ -n "$START_BLOCK" ]; then from="$START_BLOCK"; fi
  chunks=$(( (END_BLOCK - from + CHUNK_BLOCKS - 1) / CHUNK_BLOCKS ))
  [ "$chunks" -ge 0 ] || chunks=0
  echo
  info "PLAN: blocuri [$from, $END_BLOCK) în $chunks bucăți de $CHUNK_BLOCKS blocuri (~$(( CHUNK_BLOCKS * 8 / 1024 )) MB heap/bucată), loturi de $BATCH_BLOCKS"
  info "baza acum: $(mb "$DB_NOW") MB; oprire la +$MAX_GROWTH_MB MB; WAL: oprire la ${MAX_WAL_GROWTH_MB} MB/ședință (0 = fără); LSN acum $(wal_lsn)"
  info "VACUUM (ANALYZE) după fiecare bucată, pauză $PAUSE_SEC s. Verifică spațiul liber în dashboard-ul Supabase înainte."
  info "Pentru aplicare: $0 --apply"
  exit 0
fi

# --- APPLY ------------------------------------------------------------------
if [ "$RESUME" -eq 1 ]; then
  load_state
  info "RELUARE din $STATE_FILE: blocuri [$NEXT_BLOCK, $END_BLOCK), bază disc $(mb "$BASE_DB") MB (păstrată)"
else
  [ ! -f "$STATE_FILE" ] || die "există deja o rulare începută ($STATE_FILE). Folosește --resume, sau șterge fișierul dacă vrei o bază nouă."
  END_BLOCK="$(heap_blocks)"
  NEXT_BLOCK="${START_BLOCK:-0}"
  BASE_DB="$(db_bytes)"
  MAX_CHUNK_GROWTH=0
  MAX_CHUNK_WAL=0
  # Rândurile scrise după 00102 sunt deja curate, iar versiunile noi create de
  # purjare ajung tot curate — limita fixă de bloc final e corectă.
  save_state
  info "RULARE NOUĂ: blocuri [$NEXT_BLOCK, $END_BLOCK), bază disc $(mb "$BASE_DB") MB, limită +$MAX_GROWTH_MB MB"
fi

# Baza WAL e per ședință (inclusiv la --resume): WAL-ul ședințelor anterioare a
# fost reciclat / arhivat între timp.
BASE_LSN="$(wal_lsn)"
is_lsn "$BASE_LSN" || die "pg_current_wal_lsn() a întors o valoare neașteptată"
info "garda WAL: ${MAX_WAL_GROWTH_MB} MB/ședință (0 = dezactivată), LSN de start $BASE_LSN"

LIMIT_BYTES=$(( MAX_GROWTH_MB * 1024 * 1024 ))
WAL_LIMIT_BYTES=$(( MAX_WAL_GROWTH_MB * 1024 * 1024 ))
total_chunks=$(( (END_BLOCK - NEXT_BLOCK + CHUNK_BLOCKS - 1) / CHUNK_BLOCKS ))
i=0

while [ "$NEXT_BLOCK" -lt "$END_BLOCK" ]; do
  [ "$INTERRUPTED" -eq 0 ] || { info "întrerupt — reia cu: $0 --apply --resume"; exit 130; }

  DB_NOW="$(db_bytes)"
  growth=$(( DB_NOW - BASE_DB ))
  if [ $(( growth + MAX_CHUNK_GROWTH )) -gt "$LIMIT_BYTES" ]; then
    info "OPRIT înainte de bucata următoare: disc +$(mb "$growth") MB + max/bucată $(mb "$MAX_CHUNK_GROWTH") MB > limita $MAX_GROWTH_MB MB."
    info "Verifică discul (dashboard), apoi: $0 --apply --resume [--max-growth-mb N]"
    exit 2
  fi
  WAL_NOW="$(wal_since "$BASE_LSN")"
  if [ "$MAX_WAL_GROWTH_MB" -gt 0 ] && [ $(( WAL_NOW + MAX_CHUNK_WAL )) -gt "$WAL_LIMIT_BYTES" ]; then
    info "OPRIT înainte de bucata următoare: WAL generat $(mb "$WAL_NOW") MB + max/bucată $(mb "$MAX_CHUNK_WAL") MB > limita $MAX_WAL_GROWTH_MB MB."
    info "Lasă checkpoint-ul / arhivarea să recicleze WAL-ul (de regulă 10-30 min), apoi: $0 --apply --resume"
    exit 2
  fi

  i=$(( i + 1 ))
  stop=$(( NEXT_BLOCK + CHUNK_BLOCKS ))
  [ "$stop" -le "$END_BLOCK" ] || stop="$END_BLOCK"
  pct=$(( NEXT_BLOCK * 100 / (END_BLOCK > 0 ? END_BLOCK : 1) ))
  echo
  info "=== bucata $i/$total_chunks: blocuri [$NEXT_BLOCK, $stop) — $pct% gata; disc +$(mb "$growth") MB, WAL ședință $(mb "$WAL_NOW") MB"

  before="$DB_NOW"
  wal_before="$WAL_NOW"
  seg_start=$(wc -l < "$LOG" 2>/dev/null || echo 0)
  if ! run_sql "$LOG" -v apply=1 -v runner=1 -v start_block="$NEXT_BLOCK" -v stop_block="$stop" \
         -v batch_blocks="$BATCH_BLOCKS" -v sleep_ms="$SLEEP_MS"; then
    last=$(tail -n +"$(( seg_start + 1 ))" "$LOG" | grep -o 'resume with start_block=[0-9]*' | tail -n 1 | cut -d= -f2 || true)
    if is_uint "${last:-}" && [ "$last" -gt "$NEXT_BLOCK" ]; then
      NEXT_BLOCK="$last"
      save_state
    fi
    info "bucata s-a oprit (eroare sau Ctrl-C); progres salvat: next_block=$NEXT_BLOCK."
    # DROP RULE / UPDATE / CREATE RULE sunt în aceeași tranzacție, deci RULE-ul
    # nu poate lipsi; verificat oricum (psql iese la Ctrl-C fără PASUL 4).
    if rules_ok; then
      info "RULE-urile audit_logs_no_update / no_delete sunt prezente."
    else
      echo "purge-audit-run: !!! RULE-urile audit_logs NU sunt amândouă prezente — rulează ACUM:" >&2
      echo "  CREATE OR REPLACE RULE audit_logs_no_update AS ON UPDATE TO public.audit_logs DO INSTEAD NOTHING;" >&2
      echo "  CREATE OR REPLACE RULE audit_logs_no_delete AS ON DELETE TO public.audit_logs DO INSTEAD NOTHING;" >&2
    fi
    info "Reia cu: $0 --apply --resume"
    exit 1
  fi

  NEXT_BLOCK="$stop"
  save_state

  info "VACUUM (ANALYZE) public.audit_logs…"
  if ! psql "$PG_URI" -X -q -v ON_ERROR_STOP=1 \
         -c "SET statement_timeout = 0" -c "VACUUM (ANALYZE) public.audit_logs" 2>&1 | tee -i -a "$LOG"; then
    info "VACUUM a eșuat — progresul e salvat; rulează VACUUM manual, apoi $0 --apply --resume"
    exit 1
  fi

  after="$(db_bytes)"
  chunk_growth=$(( after - before ))
  [ "$chunk_growth" -le "$MAX_CHUNK_GROWTH" ] || MAX_CHUNK_GROWTH="$chunk_growth"
  WAL_NOW="$(wal_since "$BASE_LSN")"
  chunk_wal=$(( WAL_NOW - wal_before ))
  [ "$chunk_wal" -le "$MAX_CHUNK_WAL" ] || MAX_CHUNK_WAL="$chunk_wal"
  save_state
  info "bucata $i gata: disc $(mb "$after") MB (bucata $(mb "$chunk_growth") MB, total +$(mb $(( after - BASE_DB ))) MB); WAL bucata $(mb "$chunk_wal") MB, ședința $(mb "$WAL_NOW") MB"

  if [ "$NEXT_BLOCK" -lt "$END_BLOCK" ] && [ "$PAUSE_SEC" -gt 0 ] && [ "$INTERRUPTED" -eq 0 ]; then
    sleep "$PAUSE_SEC" || true
  fi
done

echo
info "toate bucățile gata. Control final (dry-run: numărătoarea trebuie să fie goală, RULE-urile prezente)…"
run_sql "$LOG" -v apply=0 || die "controlul final a eșuat (vezi $LOG)"
mv "$STATE_FILE" "$STATE_FILE.done-$(date +%Y%m%d-%H%M%S)"
info "TERMINAT. Fișierul .done rămâne pentru istoric. Spațiul e refolosibil, fișierul tabelei nu se micșorează (doar VACUUM FULL / pg_repack)."
