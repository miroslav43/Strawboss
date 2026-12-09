# shellcheck shell=bash
# scripts/remediation/2026-12-09/_pg-env.sh — SOURCED (not executed) by
# purge-audit-run.sh and apply-migration-retry.sh.
#
# pg_env_load <env-file>
#   1. DATABASE_URL from the environment, else from <env-file> (set -a; source,
#      all output suppressed — nothing from .env is ever printed);
#   2. splits the password out ONCE into PGPASSWORD (percent-decoded, exactly
#      as libpq would decode it) and sets PG_URI = the same URI WITHOUT the
#      password; DATABASE_URL is unset afterwards.
#   => every `psql "$PG_URI" …` command line (ps, /proc/*/cmdline) is
#      password-free. PGPASSWORD lives only in the environment of this shell and
#      its children (/proc/<pid>/environ: same user / root only).
# Only postgres:// / postgresql:// URIs are supported (the repo's .env format);
# a password inside the query string (?password=) is refused.
# Returns non-zero (with a message on stderr, never the URL) on failure.

# Percent-decode $1 into PCT_OUT (pure bash: no external process ever sees it).
_pg_pct_decode() {
  local LC_ALL=C
  local s="$1" out="" i=0 n=${#1} ch byte
  while [ "$i" -lt "$n" ]; do
    ch="${s:i:1}"
    if [ "$ch" = "%" ] && [[ "${s:i+1:2}" =~ ^[0-9A-Fa-f]{2}$ ]]; then
      printf -v byte '%b' "\\x${s:i+1:2}"
      out+="$byte"
      i=$((i + 3))
    else
      out+="$ch"
      i=$((i + 1))
    fi
  done
  PCT_OUT="$out"
}

# Split a postgres URI. Mirrors libpq: the credentials are everything before the
# first '@', provided no '/' comes earlier; user and password split at the first ':'.
_pg_split_url() {
  local url="$1" scheme rest auth tail userinfo user pass
  case "$url" in
    postgres://*|postgresql://*) ;;
    *) echo "_pg-env: DATABASE_URL must be a postgres:// or postgresql:// URI (key=value conninfo is not supported here)" >&2
       return 1 ;;
  esac
  scheme="${url%%://*}"
  rest="${url#*://}"
  auth="${rest%%[/@]*}"
  if [ "${rest:${#auth}:1}" = "@" ]; then
    userinfo="$auth"
    tail="${rest:$(( ${#auth} + 1 ))}"
  else
    userinfo=""
    tail="$rest"
  fi
  case "$tail" in
    *[?\&]password=*)
      echo "_pg-env: a password in the URI query string is not supported — put it in the user:password@ part" >&2
      return 1 ;;
  esac

  if [[ "$userinfo" == *:* ]]; then
    user="${userinfo%%:*}"
    pass="${userinfo#*:}"
    _pg_pct_decode "$pass"
    export PGPASSWORD="$PCT_OUT"
    PCT_OUT=""
    PG_URI="${scheme}://${user}@${tail}"
  elif [ -n "$userinfo" ]; then
    PG_URI="${scheme}://${userinfo}@${tail}"
  else
    PG_URI="${scheme}://${tail}"
  fi
  pass=""
  return 0
}

pg_env_load() {
  local env_file="$1" saved_opts rc=0
  if [ -z "${DATABASE_URL:-}" ]; then
    if [ ! -f "$env_file" ]; then
      echo "_pg-env: $env_file does not exist and DATABASE_URL is not set" >&2
      return 1
    fi
    saved_opts="$(set +o)"
    set +e +u +x
    set -a
    # shellcheck disable=SC1090
    . "$env_file" >/dev/null 2>&1 || rc=$?
    set +a
    eval "$saved_opts"
    if [ "$rc" -ne 0 ]; then
      echo "_pg-env: could not read $env_file (exit $rc)" >&2
      return 1
    fi
  fi
  if [ -z "${DATABASE_URL:-}" ]; then
    echo "_pg-env: DATABASE_URL is missing (environment or $env_file)" >&2
    return 1
  fi
  _pg_split_url "$DATABASE_URL" || return 1
  unset DATABASE_URL
  export PG_URI
  return 0
}
