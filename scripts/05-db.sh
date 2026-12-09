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
#     ./strawboss.sh db:verify              # pending + checksum drift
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

_db_psql() { psql "$DATABASE_URL" -X -q -v ON_ERROR_STOP=1 "$@"; }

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

# @cmd db:baseline "Mark migrations up to NUMBER as applied WITHOUT running them (prod: db:baseline 00101) [--yes]"
cmd_db__baseline() {
  header "Migration Baseline"
  local upto="" yes=0 arg usage="Usage: ./strawboss.sh db:baseline <number> [--yes]   e.g. db:baseline 00101"
  for arg in "$@"; do
    case "$arg" in
      --yes|-y) yes=1 ;;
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

# @cmd db:verify "Show pending migrations + checksum drift vs the ledger (exit 1 if either)"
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
  while IFS=$'\t' read -r l _; do
    [ -n "$l" ] || continue
    [ -f "$STRAWBOSS_ROOT/supabase/migrations/$l" ] || missing="$missing $l"
  done <"$_DB_LEDGER_TMP"
  _db_free_ledger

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
  echo ""
  if [ "$rc" -eq 0 ]; then success "Ledger and files agree."; else error "Ledger and files disagree (see above)."; fi
  return "$rc"
}

# @cmd db:seed "Run supabase/seed.sql"
cmd_db__seed() {
  header "Seeding Database"
  _load_env
  [ -n "${DATABASE_URL:-}" ] || { error "DATABASE_URL not set in .env"; exit 1; }
  psql "$DATABASE_URL" -f "$STRAWBOSS_ROOT/supabase/seed.sql"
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

  if psql "$DATABASE_URL" -c "SELECT 1" &>/dev/null; then
    _ok "Connection" "success"
  else
    _fail "Connection" "failed"
    return 1
  fi

  local table_count user_count trip_count machine_count parcel_count
  table_count=$(psql "$DATABASE_URL" -t -c "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'" 2>/dev/null | tr -d ' ')
  user_count=$(psql "$DATABASE_URL" -t -c "SELECT count(*) FROM users WHERE deleted_at IS NULL" 2>/dev/null | tr -d ' ')
  trip_count=$(psql "$DATABASE_URL" -t -c "SELECT count(*) FROM trips WHERE deleted_at IS NULL" 2>/dev/null | tr -d ' ')
  machine_count=$(psql "$DATABASE_URL" -t -c "SELECT count(*) FROM machines WHERE deleted_at IS NULL" 2>/dev/null | tr -d ' ')
  parcel_count=$(psql "$DATABASE_URL" -t -c "SELECT count(*) FROM parcels WHERE deleted_at IS NULL" 2>/dev/null | tr -d ' ')

  echo ""
  _info "Tables"    "${BOLD}${table_count:-?}${NC}"
  _info "Users"     "${BOLD}${user_count:-?}${NC}"
  _info "Trips"     "${BOLD}${trip_count:-?}${NC}"
  _info "Machines"  "${BOLD}${machine_count:-?}${NC}"
  _info "Parcels"   "${BOLD}${parcel_count:-?}${NC}"

  local migration_count ledger_count
  migration_count=$(find "$STRAWBOSS_ROOT/supabase/migrations" -name '*.sql' 2>/dev/null | wc -l | tr -d ' ')
  _info "Migration files" "${BOLD}$migration_count${NC}"
  ledger_count=$(psql "$DATABASE_URL" -t -c "SELECT count(*) FROM public.schema_migrations" 2>/dev/null | tr -d ' ')
  _info "Ledger (applied)" "${BOLD}${ledger_count:-none — run db:baseline on an existing DB}${NC}"
  echo ""
}
