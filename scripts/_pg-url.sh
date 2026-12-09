#!/usr/bin/env bash
# ============================================================================
# _pg-url.sh — psql FĂRĂ parola din linia de comandă.
#
# `psql "$DATABASE_URL"` pune întregul URL, cu parola, în argv-ul procesului:
# orice alt cont local (inclusiv un al doilea membru al grupului `docker`) îl
# citește din `ps` / /proc/<pid>/cmdline. Aici parola e scoasă din URL și trece
# prin PGPASSWORD (mediul unui proces e lizibil doar de proprietar și root).
#
# Se SURSEAZĂ (din scripts/_lib.sh și scripts/ops/_ops-lib.sh); nu se rulează.
# Pur funcții, fără efecte la încărcare; compatibil bash 3.2 (macOS) și Linux.
#
#   sb_pg_split_url URL   -> setează SB_PG_URL (URL-ul fără parolă) și
#                            SB_PG_PASSWORD (parola, decodată din %XX; gol dacă
#                            URL-ul nu are parolă). URL-urile care nu sunt
#                            postgres[ql]://user:parolă@... rămân neschimbate.
#   sb_pg_prepare URL     -> split + `export PGPASSWORD` DOAR dacă există parolă
#                            (un PGPASSWORD gol ar bloca .pgpass). Se apelează
#                            într-un subshell ( ... ) ca să nu scurgă în mediul
#                            procesului părinte.
#   sb_psql URL [args...] -> rulează `psql` cu URL-ul fără parolă; stdin trece
#                            neschimbat (heredoc / pipe).
# ============================================================================

sb_pg_split_url() {
  local url="${1:-}" scheme rest authority tailpart userinfo hostpart user pw
  SB_PG_URL="$url"
  SB_PG_PASSWORD=""
  case "$url" in postgres://*|postgresql://*) ;; *) return 0 ;; esac
  scheme="${url%%://*}"
  rest="${url#*://}"
  authority="${rest%%[/?]*}"           # user:parolă@gazdă:port
  tailpart="${rest#"$authority"}"      # /baza?parametri
  case "$authority" in *@*) ;; *) return 0 ;; esac
  userinfo="${authority%@*}"           # ultimul @ separă userinfo de gazdă
  hostpart="${authority##*@}"
  case "$userinfo" in *:*) ;; *) return 0 ;; esac
  user="${userinfo%%:*}"
  pw="${userinfo#*:}"
  SB_PG_URL="$scheme://$user@$hostpart$tailpart"
  # Decodare %XX. Un `\` literal se dublează întâi, ca printf %b să nu-l ia drept escape.
  pw="${pw//\\/\\\\}"
  SB_PG_PASSWORD="$(printf '%b' "${pw//%/\\x}")"
}

sb_pg_prepare() {
  sb_pg_split_url "${1:-}"
  if [ -n "$SB_PG_PASSWORD" ]; then export PGPASSWORD="$SB_PG_PASSWORD"; fi
}

sb_psql() {
  local url="${1:?sb_psql: lipsește URL-ul}"
  shift
  ( sb_pg_prepare "$url"; exec psql "$SB_PG_URL" "$@" )
}
