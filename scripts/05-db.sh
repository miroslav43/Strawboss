#!/usr/bin/env bash
# ============================================================================
# db.sh — Database commands
#
# NOTE for prod: the migration runner now keeps a ledger. On a database that is
# already migrated (prod), run `./strawboss.sh db:baseline 00101` ONCE before the
# first `db:migrate` — details above `_db_migrate_all`.
# ============================================================================

# @section "Database"

# ----------------------------------------------------------------------------
# Migration runner with a LEDGER (F59).
#
# Applied files are recorded in public.schema_migrations(filename PK, checksum,
# applied_at). `db:migrate` applies ONLY files not yet in the ledger, stops at the
# first failure (psql ON_ERROR_STOP=1) and exits non-zero. Before this, every file
# was re-run on every `db:migrate` (00023 re-created the PIN-leaking audit
# trigger each time) and a rolled-back file still printed "ok".
#
# *** FIRST USE ON AN EXISTING DATABASE (prod): run `db:baseline 00101` FIRST. ***
# The ledger starts empty; the runner REFUSES to run against a database that already
# has the app schema but an empty ledger (it would re-apply 00001..00101). Baseline
# marks files up to a number as applied WITHOUT running them:
#     ./strawboss.sh db:baseline 00101      # prod / any DB already at 00101
#     ./strawboss.sh db:verify              # pending + checksum drift + key objects
# Baseline first runs a READ-ONLY probe of key objects created by the latest migrations
# (see _DB_PROBE_OBJECTS) and refuses if one is missing (--ignore-missing overrides):
# the old runner printed "ok" for rolled-back files, so "applied" is otherwise only an
# assumption. The probe is partial; db:verify repeats it up to the ledger's last number.
#     ./strawboss.sh db:migrate             # applies 00102 and later, once each
# A fresh/empty database needs no baseline: `db:migrate` applies everything.
#
# Transaction handling per file:
#   (default)                       psql --single-transaction -f FILE -c <ledger insert>
#                                   -> the file and its ledger row commit together.
#   header `-- strawboss:no-transaction` (in the first 20 lines)
#                                   run WITHOUT a wrapping transaction — REQUIRED for
#                                   CREATE INDEX CONCURRENTLY / VACUUM etc. The file must
#                                   be idempotent (a crash before the ledger row = re-run).
#   file with its own BEGIN;/COMMIT; (legacy 00040/43/44/45/48)
#                                   run as-is, ledger row inserted afterwards.
#
# A file edited AFTER it was applied is never re-applied; `db:verify` / `db:migrate`
# report it as checksum drift (write a NEW migration instead of editing an old one).
# ----------------------------------------------------------------------------

_DB_LEDGER_TMP=""

_db_psql() { sb_psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 "$@"; }

_db_require() {
  # return (not exit) so `setup` can carry on when psql is missing, as it always did
  command -v psql &>/dev/null || { error "psql is required but not installed."; return 1; }
  _load_env
  [ -n "${DATABASE_URL:-}" ] || { error "DATABASE_URL not set in .env"; return 1; }
  return 0
}

# Host part only — never print the user:password half of the URL.
_db_target() { echo "...@${DATABASE_URL##*@}"; }

_db_ensure_ledger() {
  _db_psql <<'SQL' || return 1
SET lock_timeout = '3s';
CREATE TABLE IF NOT EXISTS public.schema_migrations (
  filename   TEXT        PRIMARY KEY,
  checksum   TEXT        NOT NULL,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
COMMENT ON TABLE public.schema_migrations IS
  'Migration ledger written by scripts/05-db.sh (db:migrate / db:baseline). Backend-only: RLS on, no policy, no grants to API roles.';
ALTER TABLE public.schema_migrations ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  -- Supabase grants new public tables to anon/authenticated by default; this ledger
  -- must not be readable or writable through the Data API.
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    EXECUTE 'REVOKE ALL ON public.schema_migrations FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    EXECUTE 'REVOKE ALL ON public.schema_migrations FROM authenticated';
  END IF;
  EXECUTE 'REVOKE ALL ON public.schema_migrations FROM PUBLIC';
EXCEPTION WHEN insufficient_privilege OR undefined_object THEN
  NULL;
END $$;
SQL
}

# Load the ledger into a temp file: "filename<TAB>checksum" per line.
_db_load_ledger() {
  _DB_LEDGER_TMP="$(mktemp)" || return 1
  _db_psql -At -F $'\t' -c "SELECT filename, checksum FROM public.schema_migrations ORDER BY filename" \
    >"$_DB_LEDGER_TMP" || { rm -f "$_DB_LEDGER_TMP"; _DB_LEDGER_TMP=""; return 1; }
}

_db_free_ledger() { if [ -n "$_DB_LEDGER_TMP" ]; then rm -f "$_DB_LEDGER_TMP"; fi; _DB_LEDGER_TMP=""; }

_db_ledger_checksum() { awk -F'\t' -v f="$1" '$1 == f {print $2; exit}' "$_DB_LEDGER_TMP"; }

# Numeric prefix of a migration file name ("00102_x.sql" -> 102); empty if none.
_db_mig_number() {
  local n="${1%%_*}"
  case "$n" in ''|*[!0-9]*) return 0 ;; esac
  echo $((10#$n))
}

# wrap | notx | self
_db_mig_mode() {
  if head -n 20 "$1" | grep -qE '^--[[:space:]]*strawboss:no-transaction'; then
    echo notx
  elif grep -qiE '^[[:space:]]*(BEGIN|START TRANSACTION)[[:space:]]*;' "$1"; then
    echo self
  else
    echo wrap
  fi
}

# SQL that records a file in the ledger. $3 = "update" (default; db:migrate) or
# "keep" (db:baseline — never overwrite an existing row).
_db_record_sql() { # filename checksum [update|keep]
  if [ "${3:-update}" = "keep" ]; then
    printf "INSERT INTO public.schema_migrations (filename, checksum) VALUES ('%s', '%s') ON CONFLICT (filename) DO NOTHING;" "$1" "$2"
  else
    printf "INSERT INTO public.schema_migrations (filename, checksum) VALUES ('%s', '%s') ON CONFLICT (filename) DO UPDATE SET checksum = EXCLUDED.checksum, applied_at = now();" "$1" "$2"
  fi
}

# ----------------------------------------------------------------------------
# Key-object probe (F59). The ledger only proves which FILES were recorded; it cannot
# tell whether a file's objects really exist. The old runner printed "ok" even for
# files that rolled back, so a baseline ("these files are applied") is an assumption.
# This read-only probe checks a CURATED list of objects created by the latest
# migrations (tables, columns, functions, indexes) so that assumption is tested where
# it matters most. Format: "NUMBER kind object" (column = table.column). Extend it
# when a migration adds something important; it only checks entries <= the number
# being baselined/verified. It is PARTIAL by design — never read "all present" as
# "every migration up to N is applied". Do NOT list objects a later migration may
# drop or rename (e.g. indexes under review in an index-hygiene migration).
# ----------------------------------------------------------------------------
_DB_PROBE_OBJECTS=(
  "00077 column beneficiaries.email"
  "00078 column trips.delivered_bale_count"
  "00081 table machine_last_positions"
  "00081 function upsert_machine_last_position"
  "00082 index idx_trips_org_sync"
  "00084 index idx_trips_org_aux_created"
  "00085 function delivery_destinations_propagate_to_trips"
  "00086 index trips_trip_number_org_key"
  "00087 table transporter_beneficiaries"
  "00087 column trip_requests.created_by_user_id"
  "00088 table beneficiary_order_settings"
  "00088 column trip_requests.comanda_order_no"
  "00089 table geocode_cache"
  "00090 column trip_requests.source_parcel_id"
  "00093 table organization_feature_changes"
  "00093 column organizations.feature_overrides"
  "00094 column bale_loads.location_unverified"
  "00096 column trips.depot_unload_started_at"
  "00097 column machine_location_events.source"
  "00098 table organization_seasons"
  "00098 column organizations.active_season_year"
  "00099 column beneficiaries.locale"
  "00100 table meteo_moisture_readings"
  "00100 table meteo_straw_snapshots"
  "00101 table meteo_climate_normals"
  "00101 table meteo_alerts"
  "00101 column meteo_org_settings.alert_lookahead_h"
)

# Probe entries (as "mig kind obj" lines) whose migration number is <= $1.
_db_probe_entries() {
  local upto="$1" e mig kind obj
  for e in "${_DB_PROBE_OBJECTS[@]}"; do
    read -r mig kind obj <<<"$e"
    [ $((10#$mig)) -le "$upto" ] || continue
    case "$mig$kind$obj" in *[!A-Za-z0-9_.]*) continue ;; esac   # constants only; belt and braces
    echo "$mig $kind $obj"
  done
}

# Prints one "NUMBER kind object" line per MISSING object (empty = all present).
# Non-zero if the probe query itself could not run (then nothing is verified).
_db_probe_missing() {
  local upto="$1" values="" mig kind obj
  while read -r mig kind obj; do
    [ -n "$mig" ] || continue
    values="$values${values:+,}('$mig','$kind','$obj')"
  done < <(_db_probe_entries "$upto")
  [ -n "$values" ] || return 0
  _db_psql -At -c "
SELECT v.mig || ' ' || v.kind || ' ' || v.obj
  FROM (VALUES $values) AS v(mig, kind, obj)
 WHERE NOT (CASE v.kind
              WHEN 'table'    THEN to_regclass('public.' || v.obj) IS NOT NULL
              WHEN 'index'    THEN to_regclass('public.' || v.obj) IS NOT NULL
              WHEN 'function' THEN EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
                                            WHERE n.nspname = 'public' AND p.proname = v.obj)
              WHEN 'column'   THEN EXISTS (SELECT 1 FROM information_schema.columns c
                                            WHERE c.table_schema = 'public'
                                              AND c.table_name  = split_part(v.obj, '.', 1)
                                              AND c.column_name = split_part(v.obj, '.', 2))
              ELSE false
            END)
 ORDER BY 1"
}

# Apply one file. Prints psql output on failure. Returns non-zero on failure.
_db_apply_one() {
  local file="$1" name checksum mode rec output rc
  name="$(basename "$file")"
  case "$name" in *[!A-Za-z0-9._-]*) echo ""; error "unsafe migration file name: $name"; return 1 ;; esac
  checksum="$(_sha256 "$file")"
  mode="$(_db_mig_mode "$file")"
  rec="$(_db_record_sql "$name" "$checksum")"
  case "$mode" in
    wrap)
      output="$(_db_psql --single-transaction -f "$file" -c "$rec" 2>&1)"; rc=$? ;;
    *)
      output="$(_db_psql -f "$file" 2>&1)"; rc=$?
      if [ "$rc" -eq 0 ]; then output="$output$(_db_psql -c "$rec" 2>&1)"; rc=$?; fi ;;
  esac
  if [ "$rc" -ne 0 ]; then
    echo -e "${RED}FAIL${NC}"
    echo "$output" | tail -n 12 | sed 's/^/      /'
    return 1
  fi
  echo -e "${GREEN}applied${NC}${DIM} ($mode)${NC}"
  return 0
}

# Core of db:migrate (also used by `setup`). $1 = --force to bypass the baseline guard.
_db_migrate_all() {
  local force=0 applied=0 skipped=0 drift="" ledger_n has_schema f name checksum recorded
  [ "${1:-}" = "--force" ] && force=1
  _db_require || return 1

  info "Target: $(_db_target)"
  _db_ensure_ledger || { error "could not create public.schema_migrations"; return 1; }
  _db_load_ledger || { error "could not read the migration ledger"; return 1; }

  ledger_n="$(wc -l <"$_DB_LEDGER_TMP" | tr -d ' ')"
  if [ "$ledger_n" -eq 0 ] && [ "$force" -eq 0 ]; then
    has_schema="$(_db_psql -At -c "SELECT to_regclass('public.users') IS NOT NULL" 2>/dev/null | tr -d ' ')" || has_schema=""
    if [ "$has_schema" = "t" ]; then
      _db_free_ledger
      error "This database already has the StrawBoss schema but an EMPTY migration ledger."
      error "Running now would re-apply every migration from 00001. Baseline first:"
      echo   "      ./strawboss.sh db:baseline <last-applied-number>   # prod: db:baseline 00101"
      echo   "      (or pass --force to apply everything anyway — only for a throw-away database)"
      return 1
    fi
  fi
  echo ""

  for f in "$STRAWBOSS_ROOT"/supabase/migrations/*.sql; do
    [ -f "$f" ] || continue
    name="$(basename "$f")"
    printf "    %-45s" "$name"
    recorded="$(_db_ledger_checksum "$name")"
    if [ -n "$recorded" ]; then
      checksum="$(_sha256 "$f")"
      if [ "$recorded" != "$checksum" ]; then
        echo -e "${YELLOW}skip${NC}${DIM} (already applied — file CHANGED since)${NC}"
        drift="$drift $name"
      else
        echo -e "${DIM}skip (applied)${NC}"
      fi
      skipped=$((skipped + 1))
      continue
    fi
    if _db_apply_one "$f"; then
      applied=$((applied + 1))
    else
      _db_free_ledger
      error "Stopped at $name. Nothing after it was applied; fix and re-run db:migrate."
      return 1
    fi
  done
  _db_free_ledger
  echo ""
  if [ -n "$drift" ]; then
    warn "Checksum drift (applied earlier, edited since — NOT re-applied):$drift"
    warn "Write a new migration instead of editing an applied one. Check: ./strawboss.sh db:verify"
  fi
  success "Migrations done: $applied applied, $skipped already applied."
  return 0
}

# @cmd db:migrate "Apply NEW supabase/migrations/*.sql once each (ledger; first time on an existing DB: db:baseline)"
cmd_db__migrate() {
  header "Running Migrations"
  _db_migrate_all "$@"
}

# @cmd db:baseline "Mark migrations up to NUMBER as applied WITHOUT running them, after a read-only key-object probe (prod: db:baseline 00101) [--yes] [--ignore-missing]"
cmd_db__baseline() {
  header "Migration Baseline"
  local upto="" yes=0 ignore_missing=0 arg usage="Usage: ./strawboss.sh db:baseline <number> [--yes] [--ignore-missing]   e.g. db:baseline 00101"
  for arg in "$@"; do
    case "$arg" in
      --yes|-y) yes=1 ;;
      --ignore-missing) ignore_missing=1 ;;
      ''|*[!0-9]*) error "$usage"; return 1 ;;
      *) upto=$((10#$arg)) ;;
    esac
  done
  [ -n "$upto" ] || { error "$usage"; return 1; }
  _db_require || return 1

  local f name n sql="" count=0 last=""
  for f in "$STRAWBOSS_ROOT"/supabase/migrations/*.sql; do
    [ -f "$f" ] || continue
    name="$(basename "$f")"
    n="$(_db_mig_number "$name")"
    [ -n "$n" ] || continue
    [ "$n" -le "$upto" ] || continue
    case "$name" in *[!A-Za-z0-9._-]*) error "unsafe migration file name: $name"; return 1 ;; esac
    sql="$sql$(_db_record_sql "$name" "$(_sha256 "$f")" keep)"$'\n'
    count=$((count + 1)); last="$name"
  done
  [ "$count" -gt 0 ] || { error "No migration files with a number <= $upto."; return 1; }

  info "Target: $(_db_target)"
  info "Will mark $count migration file(s) as APPLIED (not run), up to ${last}."
  info "Files already in the ledger are left untouched (ON CONFLICT DO NOTHING)."

  # Read-only probe: do the key objects of the claimed migrations really exist?
  local probed missing
  probed="$(_db_probe_entries "$upto" | wc -l | tr -d ' ')"
  info "Checking $probed key object(s) of migrations <= $upto against the database (read-only)..."
  if ! missing="$(_db_probe_missing "$upto")"; then
    error "The object probe could not run (no connection / no permission) — nothing was verified. Baseline NOT recorded."
    return 1
  fi
  if [ -n "$missing" ]; then
    error "These objects from migrations <= $upto are MISSING in the database (a file that rolled back, or never ran):"
    echo "$missing" | sed 's/^/      /'
    if [ "$ignore_missing" -ne 1 ]; then
      error "Refusing to baseline over them: baselined files are never re-applied, so the gap would be hidden for good."
      error "Apply the missing migration(s) by hand first, or — only if the object was removed on purpose — re-run with --ignore-missing."
      return 1
    fi
    warn "--ignore-missing: baselining ANYWAY, the objects above stay missing."
  elif [ "$probed" -gt 0 ]; then
    success "All $probed probed objects are present."
  fi
  warn "UNVERIFIED ASSUMPTION: the probe is PARTIAL ($probed curated objects). Baseline records every file up to $last as"
  warn "applied WITHOUT running or inspecting it; the old runner printed \"ok\" for rolled-back files, so anything not probed is assumed."
  warn "A baselined file is never re-applied, and db:verify only compares checksums + the same probe."
  if [ "$yes" -ne 1 ]; then
    if [ ! -t 0 ]; then error "Not a terminal — pass --yes to confirm."; return 1; fi
    local reply
    read -r -p "  Proceed? [y/N] " reply
    case "$reply" in y|Y|yes|YES) ;; *) warn "Aborted."; return 1 ;; esac
  fi

  _db_ensure_ledger || { error "could not create public.schema_migrations"; return 1; }
  printf '%s' "$sql" | _db_psql --single-transaction -f - || { error "baseline failed"; return 1; }
  success "Baselined $count file(s) up to $last. Next: ./strawboss.sh db:verify"
}

# @cmd db:verify "Show pending migrations, checksum drift and missing key objects vs the ledger (exit 1 if any)"
cmd_db__verify() {
  header "Migration Verify"
  _db_require || return 1
  info "Target: $(_db_target)"
  _db_ensure_ledger || { error "could not create public.schema_migrations"; return 1; }
  _db_load_ledger || { error "could not read the migration ledger"; return 1; }

  local f name recorded checksum pending="" drift="" ok=0 missing="" l rc=0
  for f in "$STRAWBOSS_ROOT"/supabase/migrations/*.sql; do
    [ -f "$f" ] || continue
    name="$(basename "$f")"
    recorded="$(_db_ledger_checksum "$name")"
    if [ -z "$recorded" ]; then
      pending="$pending $name"
    else
      checksum="$(_sha256 "$f")"
      if [ "$recorded" != "$checksum" ]; then drift="$drift $name"; else ok=$((ok + 1)); fi
    fi
  done
  local top=0 n probe_missing="" probe_rc=0
  while IFS=$'\t' read -r l _; do
    [ -n "$l" ] || continue
    [ -f "$STRAWBOSS_ROOT/supabase/migrations/$l" ] || missing="$missing $l"
    n="$(_db_mig_number "$l")"
    if [ -n "$n" ] && [ "$n" -gt "$top" ]; then top="$n"; fi
  done <"$_DB_LEDGER_TMP"
  _db_free_ledger
  # Key-object probe up to the highest number the ledger claims (F59).
  probe_missing="$(_db_probe_missing "$top")" || probe_rc=$?

  echo ""
  _ok "applied, checksum matches" "$ok"
  if [ -n "$pending" ]; then
    _warn "PENDING (not applied)" "$(echo $pending | wc -w | tr -d ' ') file(s):"
    for f in $pending; do echo "        $f"; done
    rc=1
  else
    _ok "pending" "none"
  fi
  if [ -n "$drift" ]; then
    _fail "CHECKSUM DRIFT (edited after apply)" "$(echo $drift | wc -w | tr -d ' ') file(s):"
    for f in $drift; do echo "        $f"; done
    rc=1
  else
    _ok "checksum drift" "none"
  fi
  [ -z "$missing" ] || _warn "in ledger but file missing" "$missing"
  if [ "$probe_rc" -ne 0 ]; then
    _warn "key-object probe" "could not run — objects NOT verified"
  elif [ -n "$probe_missing" ]; then
    _fail "KEY OBJECTS MISSING (ledger says applied, database disagrees)" "$(echo "$probe_missing" | wc -l | tr -d ' ') object(s):"
    echo "$probe_missing" | sed 's/^/        /'
    rc=1
  else
    _ok "key objects (<= $top, $(_db_probe_entries "$top" | wc -l | tr -d ' ') probed)" "all present"
  fi
  echo ""
  if [ "$rc" -eq 0 ]; then success "Ledger and files agree."; else error "Ledger and files disagree (see above)."; fi
  return "$rc"
}

# @cmd db:seed "Run supabase/seed.sql"
cmd_db__seed() {
  header "Seeding Database"
  _load_env
  [ -n "${DATABASE_URL:-}" ] || { error "DATABASE_URL not set in .env"; exit 1; }
  sb_psql "$DATABASE_URL" -f "$STRAWBOSS_ROOT/supabase/seed.sql"
  success "Database seeded."
}

# @cmd db:reset "Migrate + seed"
cmd_db__reset() {
  cmd_db__migrate
  cmd_db__seed
  success "Database reset complete."
}

# @cmd db:status "Check DB connectivity + row counts"
cmd_db__status() {
  header "Database Status"
  _load_env

  if [ -z "${DATABASE_URL:-}" ]; then
    _fail "DATABASE_URL" "not set"
    return 1
  fi

  if ! command -v psql &>/dev/null; then
    _warn "psql" "not installed — cannot probe"
    return 1
  fi

  if sb_psql "$DATABASE_URL" -c "SELECT 1" &>/dev/null; then
    _ok "Connection" "success"
  else
    _fail "Connection" "failed"
    return 1
  fi

  local table_count user_count trip_count machine_count parcel_count
  table_count=$(sb_psql "$DATABASE_URL" -t -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'" 2>/dev/null | tr -d ' ')
  user_count=$(sb_psql "$DATABASE_URL" -t -c "SELECT count(*) FROM users WHERE deleted_at IS NULL" 2>/dev/null | tr -d ' ')
  trip_count=$(sb_psql "$DATABASE_URL" -t -c "SELECT count(*) FROM trips WHERE deleted_at IS NULL" 2>/dev/null | tr -d ' ')
  machine_count=$(sb_psql "$DATABASE_URL" -t -c "SELECT count(*) FROM machines WHERE deleted_at IS NULL" 2>/dev/null | tr -d ' ')
  parcel_count=$(sb_psql "$DATABASE_URL" -t -c "SELECT count(*) FROM parcels WHERE deleted_at IS NULL" 2>/dev/null | tr -d ' ')

  echo ""
  _info "Tables"    "${BOLD}${table_count:-?}${NC}"
  _info "Users"     "${BOLD}${user_count:-?}${NC}"
  _info "Trips"     "${BOLD}${trip_count:-?}${NC}"
  _info "Machines"  "${BOLD}${machine_count:-?}${NC}"
  _info "Parcels"   "${BOLD}${parcel_count:-?}${NC}"

  local migration_count ledger_count
  migration_count=$(find "$STRAWBOSS_ROOT/supabase/migrations" -name '*.sql' 2>/dev/null | wc -l | tr -d ' ')
  _info "Migration files" "${BOLD}$migration_count${NC}"
  ledger_count=$(sb_psql "$DATABASE_URL" -t -c "SELECT count(*) FROM public.schema_migrations" 2>/dev/null | tr -d ' ')
  _info "Ledger (applied)" "${BOLD}${ledger_count:-none — run db:baseline on an existing DB}${NC}"
  echo ""
}
