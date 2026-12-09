#!/usr/bin/env bash
# ============================================================================
# _ops-lib.sh — helperi comuni pentru scripturile de operare de pe VM
#               (monitor, backup, harden-perms, docker-cleanup).
#
# Se SURSEAZĂ, nu se rulează. Nu e încărcat de strawboss.sh (glob-ul acelui
# script ia doar scripts/[!_]*.sh, fără subdirectoare).
#
# De ce nu `source .env`: scripturile astea rulează și ca root (backup) sau din
# systemd. Un .env deținut de alt utilizator, sursat într-un proces root, ar fi
# execuție de cod arbitrar. `ops_env_get` citește DOAR cheia cerută, ca text.
#
# Linux-only de facto (systemd, flock, GNU date), dar fără bashisme care nu
# merg pe bash 3.2 acolo unde se poate evita.
# ============================================================================

OPS_LIB_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Rădăcina repo-ului: din env (systemd o setează) sau două niveluri deasupra.
STRAWBOSS_ROOT="${STRAWBOSS_ROOT:-$(cd "$OPS_LIB_DIR/../.." && pwd)}"
STRAWBOSS_ENV_FILE="${STRAWBOSS_ENV_FILE:-$STRAWBOSS_ROOT/.env}"
export STRAWBOSS_ROOT
# Copia deținută de root (/usr/local/lib/strawboss, vezi `ops:install-timers`) NU e repo-ul:
# fără STRAWBOSS_ROOT explicit, rădăcina derivată ar fi greșită (am citi .env-ul altcuiva /
# am salva calea greșită). Mai bine oprim aici decât să rulăm pe o rădăcină falsă.
if [ ! -f "$STRAWBOSS_ROOT/docker-stack.yml" ]; then
  printf '%s\n' "EROARE: STRAWBOSS_ROOT=$STRAWBOSS_ROOT nu e rădăcina repo-ului StrawBoss (lipsește docker-stack.yml). Exportă STRAWBOSS_ROOT=/srv/apps/Strawboss." >&2
  exit 2
fi

# psql fără parola în argv: sb_pg_prepare / sb_psql (scripts/_pg-url.sh).
# shellcheck source=scripts/_pg-url.sh
source "$OPS_LIB_DIR/../_pg-url.sh"

ops_log()  { printf '%s [%s] %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "${OPS_TAG:-ops}" "$*" >&2; }
ops_die()  { ops_log "EROARE: $*"; exit "${2:-1}"; }

# ops_env_get KEY [DEFAULT]
# Prioritate: variabila din mediu (ex. Environment= din unitatea systemd) -> .env
# (ultima apariție) -> DEFAULT. Scoate ghilimelele de la capete și CR-ul final.
ops_env_get() {
  local key="$1" def="${2:-}" val=""
  val="${!key:-}"
  if [ -z "$val" ] && [ -r "$STRAWBOSS_ENV_FILE" ]; then
    val="$(sed -n -E "s/^[[:space:]]*(export[[:space:]]+)?${key}=(.*)$/\\2/p" "$STRAWBOSS_ENV_FILE" | tail -n 1)"
    val="${val%$'\r'}"
    case "$val" in
      \"*\") val="${val#\"}"; val="${val%\"}" ;;
      \'*\') val="${val#\'}"; val="${val%\'}" ;;
      *)     # valoare nepusă între ghilimele: taie un comentariu " # ..." final
             val="$(printf '%s' "$val" | sed -E 's/[[:space:]]+#.*$//; s/[[:space:]]+$//')" ;;
    esac
  fi
  if [ -z "$val" ]; then val="$def"; fi
  printf '%s' "$val"
}

ops_have() { command -v "$1" >/dev/null 2>&1; }

# Taie un mesaj lung (ieșiri de comenzi) și îl face pe o singură linie.
ops_clip() {
  local max="${2:-300}"
  printf '%s' "$1" | tr '\n\r\t' '   ' | sed -E 's/ +/ /g' | cut -c1-"$max"
}

# ---------------------------------------------------------------------------
# Email prin API-ul Resend (același cont pe care îl folosește aplicația).
# Cheia NU apare în linia de comandă (ps): header-ul trece prin `curl --config -`.
# Corpul JSON se construiește cu jq (escape corect), nu prin concatenare.
#
# ops_send_mail SUBIECT CORP   -> 0 = trimis, 1 = eșec, 2 = neconfigurat
# OPS_DRY_RUN=1 -> doar tipărește, nu trimite (întoarce 0).
# ---------------------------------------------------------------------------
ops_mail_configured() {
  [ -n "$(ops_env_get RESEND_API_KEY)" ] && [ -n "$(ops_env_get RESEND_FROM)" ] \
    && [ -n "$(ops_env_get MONITOR_ALERT_TO)" ]
}

ops_mail_missing() {
  local k out=""
  for k in RESEND_API_KEY RESEND_FROM MONITOR_ALERT_TO; do
    [ -n "$(ops_env_get "$k")" ] || out="$out $k"
  done
  printf '%s' "${out# }"
}

ops_send_mail() {
  local subject="$1" body="$2"
  if [ "${OPS_DRY_RUN:-0}" = "1" ]; then
    ops_log "DRY-RUN email: [$subject] $(ops_clip "$body" 400)"
    return 0
  fi
  if ! ops_mail_configured; then
    ops_log "email neconfigurat (lipsesc: $(ops_mail_missing)) — alerta rămâne doar în jurnal: [$subject]"
    return 2
  fi
  if ! ops_have jq; then
    ops_log "jq lipsește (apt install jq) — nu pot construi corpul JSON al emailului"
    return 1
  fi
  local key from to tmp code
  key="$(ops_env_get RESEND_API_KEY)"
  from="$(ops_env_get RESEND_FROM)"
  to="$(ops_env_get MONITOR_ALERT_TO)"
  tmp="$(umask 077; mktemp)" || return 1
  # MONITOR_ALERT_TO: una sau mai multe adrese separate prin virgulă/spațiu.
  if ! jq -n --arg from "$from" --arg to "$to" --arg subject "$subject" --arg text "$body" \
        '{from:$from, to:($to | split(",") | map(gsub("^\\s+|\\s+$";"")) | map(select(length>0))), subject:$subject, text:$text}' \
        >"$tmp" 2>/dev/null; then
    rm -f "$tmp"
    ops_log "nu am putut construi JSON-ul emailului"
    return 1
  fi
  code="$(printf 'header = "Authorization: Bearer %s"\n' "$key" \
    | curl -sS -m 20 -o /dev/null -w '%{http_code}' --config - \
        -H 'Content-Type: application/json' -X POST --data-binary @"$tmp" \
        https://api.resend.com/emails 2>/dev/null)"
  rm -f "$tmp"
  case "$code" in
    2??) return 0 ;;
    *)   ops_log "Resend a răspuns HTTP ${code:-fără răspuns} — emailul NU a fost trimis"; return 1 ;;
  esac
}

# ---------------------------------------------------------------------------
# Lacăt de rulare: două rulări suprapuse ale aceluiași script se exclud.
# ops_lock FIȘIER — ieșire silențioasă (0) dacă altă instanță rulează.
# ---------------------------------------------------------------------------
ops_lock() {
  local f="$1"
  if ! ops_have flock; then return 0; fi
  exec 9>"$f" || return 0
  if ! flock -n 9; then
    ops_log "altă instanță rulează încă — sar peste"
    exit 0
  fi
}

# Normalizează o valoare de timp (epoch secunde, epoch ms sau ISO 8601) în
# epoch secunde. Gol dacă nu se poate interpreta.
ops_to_epoch() {
  local v="$1"
  v="${v//\"/}"
  case "$v" in
    ''|'(nil)') return 0 ;;
    *[!0-9]*)   date -d "$v" +%s 2>/dev/null || true ;;
    *)          if [ "${#v}" -ge 13 ]; then echo $((v / 1000)); else echo "$v"; fi ;;
  esac
}
