#!/usr/bin/env bash
# ============================================================================
# strawboss-monitor.sh — monitor de disponibilitate pentru StrawBoss (F02).
#
# Rulează pe VM, din systemd (ops/systemd/strawboss-monitor*.timer):
#   minute   la fiecare minut  — replici, edge, rata de 5xx, Swarm, disc/memorie
#   daily    la 07:00          — SMS, curse aux blocate, telefoane, cozi BullMQ,
#                                backup, certificat TLS (+ rezumat zilnic opțional)
#
# Alertă = email prin API-ul Resend (RESEND_API_KEY / RESEND_FROM din .env),
# către MONITOR_ALERT_TO. Cooldown între repetări, mesaj „REZOLVAT" la revenire,
# stare în ~/.local/state/strawboss-monitor. FĂRĂ date personale în alerte: doar
# nume de verificări, contoare și durate.
#
# Utilizare:
#   strawboss-monitor.sh [minute|daily]        verificările (implicit: minute)
#   strawboss-monitor.sh --test-alert          trimite un email de probă
#   strawboss-monitor.sh --maintenance 90      suprimă alertele 90 min (reboot/deploy)
#   strawboss-monitor.sh --maintenance off
#   strawboss-monitor.sh status                starea curentă a verificărilor
#   --dry-run                                  tipărește alertele, nu le trimite
#
# Limită asumată: dacă VM-ul cade complet, monitorul nu mai poate alerta. Rezumatul
# zilnic (MONITOR_DAILY_DIGEST=1) există tocmai pentru asta: dacă el NU mai vine
# dimineața, monitorul sau VM-ul sunt căzute.
#
# Configurare (toate opționale, în .env sau în Environment= din unitate):
#   MONITOR_ALERT_TO            destinatar(i), separați prin virgulă   [OBLIGATORIU pt. email]
#   MONITOR_HOST_LABEL          etichetă în subiect (implicit: hostname)
#   MONITOR_PUBLIC_URL          implicit https://nortiauno.com
#   MONITOR_COOLDOWN_MIN        repetarea alertei active, implicit 120
#   MONITOR_FAIL_THRESHOLD      eșecuri consecutive înainte de alertă, implicit 2
#   MONITOR_JWT_PROBE           0 dezactivează sonda cu JWT ES256 fals, implicit 1
#   MONITOR_DAILY_DIGEST        1 = rezumat zilnic și când totul e OK, implicit 1
#   MONITOR_DISK_PCT / MONITOR_MEM_AVAIL_PCT   praguri, implicit 90 / 8
#   MONITOR_QUEUE_MAX_AGE       "coadă:secunde ..." (vezi DEFAULT_QUEUE_AGES)
# ============================================================================
set -uo pipefail

OPS_TAG="monitor"
# shellcheck source=scripts/ops/_ops-lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../ops/_ops-lib.sh"

# ---------------------------------------------------------------------------
# Argumente
# ---------------------------------------------------------------------------
MODE="minute"
MAINT_ARG=""
while [ $# -gt 0 ]; do
  case "$1" in
    minute|daily|status) MODE="$1" ;;
    --test-alert|test-alert) MODE="test-alert" ;;
    --maintenance) MODE="maintenance"; MAINT_ARG="${2:-}"; shift ;;
    --dry-run) export OPS_DRY_RUN=1 ;;
    -h|--help) sed -n '2,36p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) ops_die "argument necunoscut: $1 (vezi --help)" 64 ;;
  esac
  shift
done

# ---------------------------------------------------------------------------
# Configurare
# ---------------------------------------------------------------------------
_num() { # _num VALOARE DEFAULT -> întreg nenegativ
  case "$1" in ''|*[!0-9]*) printf '%s' "$2" ;; *) printf '%s' "$1" ;; esac
}
STATE_DIR="${STRAWBOSS_MONITOR_STATE:-${HOME:-/tmp}/.local/state/strawboss-monitor}"
mkdir -p "$STATE_DIR" 2>/dev/null || ops_die "nu pot crea $STATE_DIR"
chmod 700 "$STATE_DIR" 2>/dev/null || true

HOST_LABEL="$(ops_env_get MONITOR_HOST_LABEL "$(hostname -s 2>/dev/null || echo vm)")"
PUBLIC_URL="$(ops_env_get MONITOR_PUBLIC_URL https://nortiauno.com)"
COOLDOWN_SEC=$(( $(_num "$(ops_env_get MONITOR_COOLDOWN_MIN 120)" 120) * 60 ))
THRESHOLD="$(_num "$(ops_env_get MONITOR_FAIL_THRESHOLD 2)" 2)"
JWT_PROBE="$(ops_env_get MONITOR_JWT_PROBE 1)"
DAILY_DIGEST="$(ops_env_get MONITOR_DAILY_DIGEST 1)"
DISK_PCT="$(_num "$(ops_env_get MONITOR_DISK_PCT 90)" 90)"
MEM_AVAIL_PCT="$(_num "$(ops_env_get MONITOR_MEM_AVAIL_PCT 8)" 8)"
NGINX_CONTAINER="$(ops_env_get MONITOR_NGINX_CONTAINER strawboss-nginx-1)"
NGINX_HOSTS="$(ops_env_get MONITOR_NGINX_HOSTS 'nortiauno.com www.nortiauno.com')"
NGINX_WINDOW_SEC=$(( $(_num "$(ops_env_get MONITOR_NGINX_WINDOW_MIN 10)" 10) * 60 ))
BACKEND_SERVICE_PREFIX="$(ops_env_get MONITOR_BACKEND_PREFIX strawboss-app_strawboss-backend)"
STACK_PREFIX="$(ops_env_get MONITOR_STACK_PREFIX strawboss-app_)"
AUTH_MAX_MS="$(_num "$(ops_env_get MONITOR_AUTH_MAX_MS 2000)" 2000)"
BACKUP_STATUS_FILE="$(ops_env_get BACKUP_STATUS_FILE /srv/backups/.strawboss-backup.status)"
BACKUP_MAX_AGE_H="$(_num "$(ops_env_get MONITOR_BACKUP_MAX_AGE_H 36)" 36)"

# Cadența așteptată a cozilor (secunde de la ultima rulare reușită). Cheile
# `strawboss:jobs:last_ok:<coadă>` le scrie pachetul B3; ~3-4x cadența reală.
# Meteo e exclus: depinde de METEO_JOBS_ENABLED și de opt-in per organizație.
DEFAULT_QUEUE_AGES="geofence-check:900 presence-deadman:900 truck-idle-check:1800 alert-evaluation:3600 reconciliation:10800 sync-cleanup:100800 pin-regen:100800 gps-retention:100800 stale-plan-sweep:100800"
QUEUE_AGES="$(ops_env_get MONITOR_QUEUE_MAX_AGE "$DEFAULT_QUEUE_AGES")"

NOW="$(date +%s)"
MAIL_FAILED=0
MAINT=0
DIGEST=""
PROBLEMS=0

# ---------------------------------------------------------------------------
# Starea verificărilor + alertarea
# ---------------------------------------------------------------------------
_safe_key() { printf '%s' "$1" | tr -c 'A-Za-z0-9._-' '_'; }

_state_get() { # key field default
  local f="$STATE_DIR/$(_safe_key "$1").state" v
  if [ ! -f "$f" ]; then printf '%s' "$3"; return; fi
  v="$(sed -n "s/^$2=//p" "$f" | head -n 1)"
  printf '%s' "${v:-$3}"
}

_state_put() { # key status fails since last_alert msg
  local f="$STATE_DIR/$(_safe_key "$1").state" tmp
  tmp="$f.$$"
  printf 'status=%s\nfails=%s\nsince=%s\nlast_alert=%s\nmsg=%s\n' \
    "$2" "$3" "$4" "$5" "$(ops_clip "$6" 200)" >"$tmp" && mv "$tmp" "$f"
}

maintenance_active() {
  local f="$STATE_DIR/MAINTENANCE" until
  [ -f "$f" ] || return 1
  until="$(head -n 1 "$f" 2>/dev/null)"
  case "$until" in ''|*[!0-9]*) rm -f "$f"; return 1 ;; esac
  if [ "$NOW" -lt "$until" ]; then return 0; fi
  rm -f "$f"
  return 1
}

_dur() { # secunde -> "N min" / "N h"
  local s="$1"
  if [ "$s" -lt 5400 ]; then printf '%s min' $(( (s + 30) / 60 )); else printf '%s h' $(( (s + 1800) / 3600 )); fi
}

_mail_body() { # titlu detaliu extra
  printf 'Monitor StrawBoss — notificare automată.\n\nVerificare: %s\nDetalii: %s\nGazdă: %s\nOra (UTC): %s\n%s\n\nDiagnostic rapid pe VM:\n  ./strawboss.sh stack:status\n  docker service ps strawboss-app_strawboss-backend --no-trunc\n  ./scripts/monitor/strawboss-monitor.sh status\nOprire temporară a alertelor (reboot/deploy): ./scripts/monitor/strawboss-monitor.sh --maintenance 90\n' \
    "$1" "$2" "$HOST_LABEL" "$(date -u '+%Y-%m-%d %H:%M:%S')" "$3"
}

# record KEY TITLU ok|fail DETALIU [PRAG]
#   fail ×PRAG consecutive  -> ALERTĂ (o dată), apoi repetare la fiecare COOLDOWN
#   ok după alertă          -> REZOLVAT
record() {
  local key="$1" title="$2" res="$3" detail="${4:-}" thr="${5:-$THRESHOLD}"
  local prev fails since last
  prev="$(_state_get "$key" status ok)"
  fails="$(_state_get "$key" fails 0)"
  since="$(_state_get "$key" since 0)"
  last="$(_state_get "$key" last_alert 0)"

  if [ "$res" = "ok" ]; then
    DIGEST="${DIGEST}  [OK] ${title}"$'\n'
  else
    DIGEST="${DIGEST}  [PROBLEMĂ] ${title}: ${detail}"$'\n'
    PROBLEMS=$((PROBLEMS + 1))
  fi

  if maintenance_active; then
    ops_log "mentenanță activă — $key=$res ($detail) fără alertă"
    return 0
  fi

  if [ "$res" = "fail" ]; then
    fails=$((fails + 1))
    if [ "$fails" -ge "$thr" ]; then
      if [ "$prev" != "alert" ]; then
        ops_log "ALERTĂ $key: $detail"
        if ops_send_mail "[StrawBoss][$HOST_LABEL] ALERTĂ: $title" "$(_mail_body "$title" "$detail" "")"; then
          _state_put "$key" alert "$fails" "$NOW" "$NOW" "$detail"; return 0
        fi
        MAIL_FAILED=1
        _state_put "$key" ok "$fails" 0 0 "$detail"   # reîncearcă trimiterea la rularea următoare
        return 0
      elif [ $((NOW - last)) -ge "$COOLDOWN_SEC" ]; then
        ops_log "REPETARE $key: $detail"
        if ops_send_mail "[StrawBoss][$HOST_LABEL] ÎNCĂ ACTIV: $title" \
             "$(_mail_body "$title" "$detail" "Problema e activă de $(_dur $((NOW - since))).")"; then
          _state_put "$key" alert "$fails" "$since" "$NOW" "$detail"; return 0
        fi
        MAIL_FAILED=1
      fi
    fi
    _state_put "$key" "$prev" "$fails" "$since" "$last" "$detail"
  else
    if [ "$prev" = "alert" ]; then
      ops_log "REZOLVAT $key"
      if ops_send_mail "[StrawBoss][$HOST_LABEL] REZOLVAT: $title" \
           "$(_mail_body "$title" "revenit la normal" "A fost activă ~$(_dur $((NOW - since))).")"; then
        _state_put "$key" ok 0 0 0 ""; return 0
      fi
      MAIL_FAILED=1
      return 0   # rămâne „alert" până se poate trimite mesajul de revenire
    fi
    if [ "$prev" != "ok" ] || [ "$fails" != "0" ] || [ ! -f "$STATE_DIR/$(_safe_key "$key").state" ]; then
      _state_put "$key" ok 0 0 0 ""
    fi
  fi
}

# ---------------------------------------------------------------------------
# Verificări — minut
# ---------------------------------------------------------------------------
check_docker() {
  DOCKER_OK=1
  local out
  if ! out="$(docker ps --format '{{.Names}}' 2>&1)"; then
    DOCKER_OK=0
    record docker "Docker daemon" fail "docker ps a eșuat: $(ops_clip "$out" 160)" 1
    return
  fi
  record docker "Docker daemon" ok
}

check_nginx_container() {
  local out
  if ! out="$(docker ps --filter "name=^${NGINX_CONTAINER}\$" --format '{{.Status}}' 2>&1)"; then
    return
  fi
  if [ -z "$out" ]; then
    record nginx-container "Containerul nginx (edge)" fail \
      "$NGINX_CONTAINER nu rulează — toate site-urile sunt căzute. Cauză cunoscută: Caddy de pe gazdă ocupă 80/443 (vezi ops/REBOOT-RUNBOOK.md)" 1
  else
    record nginx-container "Containerul nginx (edge)" ok
  fi
}

check_swarm() {
  local out line name rep run want bad=""
  if ! out="$(docker service ls --format '{{.Name}} {{.Replicas}}' 2>&1)"; then
    record swarm "Servicii Swarm" fail "docker service ls a eșuat: $(ops_clip "$out" 160)"
    return
  fi
  while IFS= read -r line; do
    [ -n "$line" ] || continue
    name="${line%% *}"
    case "$name" in "${STACK_PREFIX}"*) ;; *) continue ;; esac
    rep="$(printf '%s' "$line" | awk '{print $2}')"
    run="${rep%%/*}"; want="${rep##*/}"
    case "$run$want" in *[!0-9]*) continue ;; esac
    if [ "$run" -lt "$want" ]; then bad="$bad ${name#${STACK_PREFIX}}=$run/$want"; fi
  done <<<"$out"
  if [ -n "$bad" ]; then
    record swarm "Servicii Swarm (replici lipsă)" fail "replici rulând/dorite:${bad}"
  else
    record swarm "Servicii Swarm (replici lipsă)" ok
  fi
}

# Sonda din interiorul fiecărei replici. Rulează în procesul `node` din imaginea
# backend (are mereu node; wget din busybox nu garantează nici -S, nici cod de stare).
#   live  = GET /api/v1/health/live        (B2; 404 = imagine veche -> cade pe /health)
#   auth  = GET /api/v1/profile cu un JWT ES256 FALS -> trebuie 401 în < 2 s.
#           O replică blocată pe JWKS (incidentul 12-07/12-08, ~20 h) nu răspunde,
#           deși /health rămâne verde — exact ce nu vede healthcheck-ul Swarm.
read -r -d '' PROBE_JS <<'EOF'
const http = require('http');
const port = Number(process.env.PORT || 3001);
const get = (path, headers, timeout) => new Promise((res) => {
  const t = Date.now();
  const r = http.get({ host: '127.0.0.1', port, path, headers, timeout }, (resp) => {
    resp.resume();
    resp.on('end', () => res({ code: resp.statusCode, ms: Date.now() - t }));
  });
  r.on('timeout', () => { r.destroy(); res({ code: 'timeout', ms: Date.now() - t }); });
  r.on('error', (e) => res({ code: 'err_' + (e.code || 'x'), ms: Date.now() - t }));
});
const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
(async () => {
  const l = await get('/api/v1/health/live', {}, 4000);
  console.log('live ' + l.code + ' ' + l.ms);
  if (l.code === 404) {
    const h = await get('/api/v1/health', {}, 4000);
    console.log('health ' + h.code + ' ' + h.ms);
  }
  if (process.env.MONITOR_JWT_PROBE !== '0') {
    const tok = b64({ alg: 'ES256', typ: 'JWT', kid: 'strawboss-monitor' }) + '.' +
      b64({ sub: '00000000-0000-0000-0000-000000000000', role: 'authenticated',
            aud: 'authenticated', iss: 'strawboss-monitor', exp: Math.floor(Date.now() / 1000) + 600 }) + '.' +
      require('crypto').randomBytes(64).toString('base64url');
    const a = await get('/api/v1/profile', { Authorization: 'Bearer ' + tok }, 5000);
    console.log('auth ' + a.code + ' ' + a.ms);
  }
})();
EOF

check_replicas() {
  local rows id name slot out rc live_line health_line auth_line code ms found=0
  rows="$(docker ps --filter "name=${BACKEND_SERVICE_PREFIX}" --filter status=running --format '{{.ID}} {{.Names}}' 2>/dev/null)"
  while IFS=' ' read -r id name; do
    [ -n "$id" ] || continue
    found=$((found + 1))
    slot="$(printf '%s' "$name" | sed -E 's/.*strawboss-backend\.([0-9]+)\..*/\1/')"
    case "$slot" in ''|*[!0-9]*) slot="$found" ;; esac
    out="$(MONITOR_JWT_PROBE="$JWT_PROBE" timeout 20 docker exec -e MONITOR_JWT_PROBE "$id" node -e "$PROBE_JS" 2>&1)"
    rc=$?
    if [ "$rc" -ne 0 ]; then
      record "replica-$slot-live" "Backend replica $slot răspunde" fail \
        "sonda din container a eșuat/expirat (rc=$rc): $(ops_clip "$out" 120)"
      record "replica-$slot-auth" "Backend replica $slot — verificare JWT" fail "sonda indisponibilă (rc=$rc)"
      continue
    fi
    live_line="$(printf '%s\n' "$out" | sed -n 's/^live //p' | head -n 1)"
    health_line="$(printf '%s\n' "$out" | sed -n 's/^health //p' | head -n 1)"
    auth_line="$(printf '%s\n' "$out" | sed -n 's/^auth //p' | head -n 1)"

    code="${live_line%% *}"; ms="${live_line##* }"
    if [ "$code" = "200" ]; then
      record "replica-$slot-live" "Backend replica $slot răspunde" ok
    elif [ "$code" = "404" ] && [ -n "$health_line" ]; then
      # imagine fără /health/live (înainte de B2): tratăm 404 ca „vechi", nu ca alertă
      code="${health_line%% *}"; ms="${health_line##* }"
      if [ "$code" = "200" ]; then
        record "replica-$slot-live" "Backend replica $slot răspunde" ok
      else
        record "replica-$slot-live" "Backend replica $slot răspunde" fail "/health a dat $code în ${ms} ms"
      fi
    else
      record "replica-$slot-live" "Backend replica $slot răspunde" fail "/health/live a dat ${code:-fără răspuns} în ${ms:-?} ms"
    fi

    if [ "$JWT_PROBE" != "0" ]; then
      if [ -z "$auth_line" ]; then
        record "replica-$slot-auth" "Backend replica $slot — verificare JWT" fail "sonda JWT nu a întors rezultat"
      else
        code="${auth_line%% *}"; ms="${auth_line##* }"
        if [ "$code" = "401" ] && [ "${ms:-99999}" -le "$AUTH_MAX_MS" ] 2>/dev/null; then
          record "replica-$slot-auth" "Backend replica $slot — verificare JWT" ok
        else
          record "replica-$slot-auth" "Backend replica $slot — verificare JWT" fail \
            "JWT fals: răspuns $code în ${ms} ms (așteptat 401 sub ${AUTH_MAX_MS} ms; 503/timeout = JWKS blocat)"
        fi
      fi
    fi
  done <<<"$rows"
  if [ "$found" -eq 0 ]; then
    record replicas-found "Replici backend (containere găsite)" fail "niciun container ${BACKEND_SERVICE_PREFIX}.* în stare running" 1
  else
    record replicas-found "Replici backend (containere găsite)" ok
  fi
}

check_public() {
  local res code t slow
  res="$(curl -s -m 10 -o /dev/null -w '%{http_code} %{time_total}' "$PUBLIC_URL/api/v1/health" 2>/dev/null)"
  [ -n "$res" ] || res="000 0"
  code="${res%% *}"; t="${res##* }"
  slow="$(awk -v t="$t" 'BEGIN{print (t+0 > 3.0) ? 1 : 0}' 2>/dev/null || echo 0)"
  if [ "$code" = "200" ] && [ "$slow" = "0" ]; then
    record public-api "API public prin nginx (/api/v1/health)" ok
  else
    record public-api "API public prin nginx (/api/v1/health)" fail "cod HTTP=$code timp=${t}s (000 = fără răspuns / expirat)"
  fi
  res="$(curl -s -m 10 -o /dev/null -w '%{http_code} %{time_total}' "$PUBLIC_URL/healthz" 2>/dev/null)"
  [ -n "$res" ] || res="000 0"
  code="${res%% *}"; t="${res##* }"
  if [ "$code" = "200" ]; then
    record public-admin "Admin web prin nginx (/healthz)" ok
  else
    record public-admin "Admin web prin nginx (/healthz)" fail "cod HTTP=$code timp=${t}s (000 = fără răspuns / expirat)"
  fi
}

# Rata de 5xx/504 pe /api/v1/ din logul nginx. Se numără DOAR de la ultima rulare
# (docker logs --since/--until), iar evaluarea se face pe fereastra glisantă de
# NGINX_WINDOW_SEC: incidentul JWKS a dat ~1-2 de 504/min (nu un vârf pe minut),
# deci un prag „pe ultimul minut" l-ar fi ratat.
#   ALERTĂ dacă în fereastră:  >= 3 răspunsuri 502/503/504   SAU
#                              >= 5% 5xx din cel puțin 20 de cereri
check_nginx_rate() {
  local last_file="$STATE_DIR/nginx-last-ts" win="$STATE_DIR/nginx-window.log"
  local since logs counts total n5 n50 sum_t sum_5 sum_50 cutoff
  since="$(cat "$last_file" 2>/dev/null || echo $((NOW - 60)))"
  case "$since" in ''|*[!0-9]*) since=$((NOW - 60)) ;; esac
  if [ $((NOW - since)) -gt 300 ]; then since=$((NOW - 60)); fi
  if [ "$since" -ge "$NOW" ]; then return 0; fi
  # BORNĂ: `docker logs --since` fără --tail citește TOT fișierul json-file (pe VM,
  # logul nginx nerotit are ~1 GB: 40-60 s pe interogare). Cu --tail daemonul caută de la
  # coadă (0,15 s). 20000 de linii e mult peste traficul unui minut; `timeout` plafonează
  # oricum durata, ca rulările să nu se suprapună (ops_lock le-ar sări, deci 5xx-ul n-ar
  # mai fi verificat la timp).
  local rc=0
  logs="$(timeout 20 docker logs --tail 20000 --since "$since" --until "$NOW" "$NGINX_CONTAINER" 2>&1)" || rc=$?
  if [ "$rc" -eq 124 ]; then
    # Fereastra se sare (ultima oră rămâne neatinsă; `since` rămâne în urmă, max 300 s), dar
    # un daemon care nu răspunde la `docker logs` în 20 s ORBEȘTE verificarea de 5xx: apare ca
    # problemă proprie (alertă după MONITOR_FAIL_THRESHOLD rulări consecutive).
    ops_log "docker logs a depășit 20 s pe $NGINX_CONTAINER — sar peste fereastra asta (daemon încărcat?)"
    record nginx-logs "Citirea logului nginx (rata de 5xx)" fail "docker logs a depășit 20 s — verificarea de 5xx nu rulează"
    return 0
  elif [ "$rc" -ne 0 ]; then
    return 0   # container absent: îl raportează check_nginx_container
  fi
  record nginx-logs "Citirea logului nginx (rata de 5xx)" ok
  counts="$(printf '%s\n' "$logs" | awk -v hosts="$NGINX_HOSTS" '
    BEGIN { c = split(hosts, h, " "); for (i = 1; i <= c; i++) okh[h[i]] = 1 }
    /^[0-9a-fA-F:.]+ - / {                       # doar linii de acces (nu error_log)
      c = split($0, q, "\"");
      if (c < 3) next;
      split(q[2], r, " ");
      if (r[2] !~ /^\/api\/v1\//) next;
      m = split(q[1], p, " "); host = p[m];       # gazda (format sb_main); vechiul `main` nu are
      if (host ~ /\]$/) host = "";
      if (host != "" && !(host in okh)) next;
      split(q[3], s, " "); st = s[1] + 0;
      total++;
      if (st >= 500 && st <= 599) n5++;
      if (st == 502 || st == 503 || st == 504) n50++;
    }
    END { printf "%d %d %d\n", total, n5, n50 }')"
  read -r total n5 n50 <<<"$counts"
  printf '%s\n' "$NOW" >"$last_file"
  printf '%s %s %s %s\n' "$NOW" "${total:-0}" "${n5:-0}" "${n50:-0}" >>"$win"
  cutoff=$((NOW - 3600))
  awk -v c="$cutoff" '$1 >= c' "$win" >"$win.tmp" 2>/dev/null && mv "$win.tmp" "$win"
  cutoff=$((NOW - NGINX_WINDOW_SEC))
  read -r sum_t sum_5 sum_50 <<<"$(awk -v c="$cutoff" '$1 > c {t+=$2; a+=$3; b+=$4} END {printf "%d %d %d\n", t, a, b}' "$win")"
  if [ "${sum_50:-0}" -ge 3 ] || { [ "${sum_t:-0}" -ge 20 ] && [ $((sum_5 * 100)) -ge $((sum_t * 5)) ]; }; then
    record nginx-5xx "Rată mare de 5xx/504 pe /api/v1/" fail \
      "ultimele $((NGINX_WINDOW_SEC / 60)) min: ${sum_t} cereri, ${sum_5} răspunsuri 5xx, ${sum_50} de 502/503/504"
  else
    record nginx-5xx "Rată mare de 5xx/504 pe /api/v1/" ok
  fi
}

check_resources() {
  local pct total avail
  pct="$(df -P / 2>/dev/null | awk 'NR==2{gsub("%","",$5); print $5}')"
  case "$pct" in ''|*[!0-9]*) ;; *)
    if [ "$pct" -ge "$DISK_PCT" ]; then
      record disk "Spațiu pe disc (/)" fail "ocupat ${pct}% (prag ${DISK_PCT}%)"
    else
      record disk "Spațiu pe disc (/)" ok
    fi ;;
  esac
  read -r total avail <<<"$(awk '/^MemTotal:/{t=$2} /^MemAvailable:/{a=$2} END{printf "%d %d", t, a}' /proc/meminfo 2>/dev/null)"
  if [ "${total:-0}" -gt 0 ]; then
    if [ $((avail * 100)) -lt $((total * MEM_AVAIL_PCT)) ]; then
      record memory "Memorie disponibilă" fail "disponibil $((avail * 100 / total))% din RAM (prag ${MEM_AVAIL_PCT}%)"
    else
      record memory "Memorie disponibilă" ok
    fi
  fi
}

run_minute() {
  check_docker
  if [ "${DOCKER_OK:-0}" = "1" ]; then
    check_nginx_container
    check_swarm
    check_replicas
    check_nginx_rate
  fi
  check_public
  check_resources
}

# ---------------------------------------------------------------------------
# Verificări — zilnic
# ---------------------------------------------------------------------------
check_database() {
  local url out rc
  url="$(ops_env_get DATABASE_URL)"
  if [ -z "$url" ]; then
    record db-config "Verificări zilnice pe baza de date" fail "DATABASE_URL lipsește din .env" 1; return
  fi
  if ! ops_have psql; then
    record db-config "Verificări zilnice pe baza de date" fail "psql nu e instalat pe VM" 1; return
  fi
  # Parola din DATABASE_URL NU trece prin argv (ps / /proc/<pid>/cmdline sunt lizibile de
  # alte conturi locale): sb_pg_prepare o mută în PGPASSWORD, doar în subshell-ul $( ).
  out="$(sb_pg_prepare "$url"; PGCONNECT_TIMEOUT=10 timeout 60 psql "$SB_PG_URL" -X -A -t -q -v ON_ERROR_STOP=1 -F '|' 2>&1 <<'SQL'
SET application_name = 'strawboss-monitor';
SET default_transaction_read_only = on;
BEGIN READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';
\echo @@sms
SELECT kind, count(*) AS total, count(*) FILTER (WHERE status = 'failed') AS failed
  FROM outbound_messages
 WHERE channel = 'sms' AND created_at >= now() - interval '24 hours' AND status <> 'pending'
 GROUP BY kind ORDER BY kind;
\echo @@pending
SELECT count(*) FROM outbound_messages
 WHERE channel = 'sms' AND status = 'pending' AND created_at < now() - interval '2 hours';
\echo @@aux
SELECT count(*) FROM trips
 WHERE is_auxiliary AND status::text = 'loaded' AND deleted_at IS NULL
   AND COALESCE(loading_completed_at, updated_at, created_at) < now() - interval '7 days';
\echo @@phones
SELECT count(*) FILTER (WHERE last_checkin_at >= now() - interval '24 hours'), count(*)
  FROM devices WHERE deleted_at IS NULL;
\echo @@end
COMMIT;
SQL
)"
  rc=$?
  if [ "$rc" -ne 0 ] || ! printf '%s\n' "$out" | grep -q '^@@end$'; then
    record db-reachable "Baza de date (verificările zilnice)" fail "psql a eșuat (rc=$rc): $(ops_clip "$out" 160)" 1
    return
  fi
  record db-reachable "Baza de date (verificările zilnice)" ok

  _section() { printf '%s\n' "$out" | awk -v s="@@$1" '$0 == s {f=1; next} /^@@/ {f=0} f'; }

  # 1) rata de eșec SMS pe tip, în 24 h (>= 5 eșecuri ȘI >= 30%)
  local bad="" kind total failed
  while IFS='|' read -r kind total failed; do
    [ -n "$kind" ] || continue
    case "$total$failed" in *[!0-9]*) continue ;; esac
    if [ "$failed" -ge 5 ] && [ $((failed * 100)) -ge $((total * 30)) ]; then
      bad="$bad ${kind}=${failed}/${total};"
    fi
  done <<<"$(_section sms)"
  if [ -n "$bad" ]; then
    record sms-failure "SMS: rată mare de eșec pe tip (24 h)" fail "eșuate/total pe tip:${bad}" 1
  else
    record sms-failure "SMS: rată mare de eșec pe tip (24 h)" ok
  fi

  local n
  n="$(_section pending | head -n 1)"
  case "$n" in ''|*[!0-9]*) ;; *)
    if [ "$n" -gt 0 ]; then
      record sms-pending "SMS blocate în așteptare (> 2 h)" fail "$n SMS pending de peste 2 h — gateway-ul nu le preia" 1
    else
      record sms-pending "SMS blocate în așteptare (> 2 h)" ok
    fi ;;
  esac

  n="$(_section aux | head -n 1)"
  case "$n" in ''|*[!0-9]*) ;; *)
    if [ "$n" -gt 0 ]; then
      record aux-loaded "Curse auxiliare blocate în «loaded» > 7 zile" fail "$n curse aux nefinalizate (link CMR nefolosit?)" 1
    else
      record aux-loaded "Curse auxiliare blocate în «loaded» > 7 zile" ok
    fi ;;
  esac

  local seen total_dev prev
  IFS='|' read -r seen total_dev <<<"$(_section phones | head -n 1)"
  case "$seen$total_dev" in ''|*[!0-9]*) ;; *)
    prev="$(cat "$STATE_DIR/phones-seen.last" 2>/dev/null || echo 0)"
    case "$prev" in ''|*[!0-9]*) prev=0 ;; esac
    printf '%s\n' "$seen" >"$STATE_DIR/phones-seen.last"
    if [ "$seen" -eq 0 ]; then
      record phones-seen "Telefoane văzute în ultimele 24 h" fail "niciun telefon nu a dat check-in în 24 h (din $total_dev înregistrate)" 1
    elif [ "$prev" -ge 5 ] && [ $((seen * 100)) -lt $((prev * 60)) ]; then
      record phones-seen "Telefoane văzute în ultimele 24 h" fail "scădere bruscă: $seen față de $prev ieri (din $total_dev înregistrate)" 1
    else
      record phones-seen "Telefoane văzute în ultimele 24 h" ok
      DIGEST="${DIGEST}       telefoane văzute: $seen / $total_dev"$'\n'
    fi ;;
  esac
}

check_redis_jobs() {
  local pw cid pair q age keys="" out i=0 val ep stale="" missing=0 total=0 line
  pw="$(ops_env_get REDIS_PASSWORD)"
  cid="$(docker ps --filter "name=${STACK_PREFIX}redis" --filter status=running --format '{{.ID}}' 2>/dev/null | head -n 1)"
  if [ -z "$cid" ]; then
    record redis-jobs "Redis / cadența cozilor BullMQ" fail "containerul Redis nu rulează" 1; return
  fi
  for pair in $QUEUE_AGES; do keys="$keys strawboss:jobs:last_ok:${pair%%:*}"; done
  # parola trece prin mediul clientului docker (-e VAR fără valoare), nu prin argv
  # shellcheck disable=SC2086
  out="$(REDISCLI_AUTH="$pw" timeout 20 docker exec -e REDISCLI_AUTH "$cid" redis-cli --no-auth-warning MGET $keys 2>&1)"
  if [ $? -ne 0 ] || printf '%s' "$out" | grep -qiE 'NOAUTH|WRONGPASS|ERR|refused'; then
    record redis-jobs "Redis / cadența cozilor BullMQ" fail "redis-cli a eșuat: $(ops_clip "$out" 140)" 1; return
  fi
  while IFS= read -r line; do
    pair="$(printf '%s' "$QUEUE_AGES" | tr ' ' '\n' | sed -n "$((i + 1))p")"
    i=$((i + 1))
    [ -n "$pair" ] || continue
    q="${pair%%:*}"; age="${pair##*:}"; total=$((total + 1))
    ep="$(ops_to_epoch "$line")"
    if [ -z "$ep" ]; then missing=$((missing + 1)); continue; fi
    if [ $((NOW - ep)) -gt "$age" ]; then stale="$stale ${q}(acum $(_dur $((NOW - ep))), max $(_dur "$age"));"; fi
  done <<<"$out"
  if [ -n "$stale" ]; then
    record redis-jobs "Cozi BullMQ fără rulare recentă" fail "întârziate:${stale}" 1
  else
    record redis-jobs "Cozi BullMQ fără rulare recentă" ok
    if [ "$missing" -gt 0 ]; then
      DIGEST="${DIGEST}       cozi neinstrumentate (cheia last_ok lipsește încă): $missing din $total"$'\n'
    fi
  fi
  # snapshot-ul RDB (BullMQ supraviețuiește restartului doar dacă ultimul bgsave a reușit)
  out="$(REDISCLI_AUTH="$pw" timeout 20 docker exec -e REDISCLI_AUTH "$cid" redis-cli --no-auth-warning INFO persistence 2>/dev/null | tr -d '\r' | sed -n 's/^rdb_last_bgsave_status://p')"
  if [ -n "$out" ] && [ "$out" != "ok" ]; then
    record redis-rdb "Redis: ultimul bgsave RDB" fail "rdb_last_bgsave_status=$out" 1
  elif [ -n "$out" ]; then
    record redis-rdb "Redis: ultimul bgsave RDB" ok
  fi
}

check_backup_fresh() {
  local f="$BACKUP_STATUS_FILE" st ts msg age
  if [ ! -r "$f" ]; then
    DIGEST="${DIGEST}       backup: fișier de stare absent ($f) — backup-ul nu a rulat încă / nu e instalat"$'\n'
    if [ "$(ops_env_get MONITOR_REQUIRE_BACKUP 0)" = "1" ]; then
      record backup-fresh "Backup restic" fail "nu există $f" 1
    fi
    return
  fi
  st="$(sed -n 's/^status=//p' "$f" | head -n 1)"
  ts="$(sed -n 's/^ts=//p' "$f" | head -n 1)"
  msg="$(sed -n 's/^msg=//p' "$f" | head -n 1)"
  case "$ts" in ''|*[!0-9]*) ts=0 ;; esac
  age=$((NOW - ts))
  if [ "$st" = "fail" ]; then
    record backup-fresh "Backup restic" fail "ultima rulare a EȘUAT: $(ops_clip "$msg" 120)" 1
  elif [ "$age" -gt $((BACKUP_MAX_AGE_H * 3600)) ]; then
    record backup-fresh "Backup restic" fail "ultimul backup reușit are $(_dur "$age") (prag ${BACKUP_MAX_AGE_H} h)" 1
  else
    record backup-fresh "Backup restic" ok
  fi
}

check_tls() {
  local d end end_ep days
  ops_have openssl || return 0
  for d in $(ops_env_get MONITOR_TLS_DOMAINS nortiauno.com); do
    end="$(printf '' | timeout 15 openssl s_client -servername "$d" -connect "$d:443" 2>/dev/null \
            | openssl x509 -noout -enddate 2>/dev/null | sed -n 's/^notAfter=//p')"
    end_ep="$(date -d "$end" +%s 2>/dev/null || true)"
    if [ -z "$end_ep" ]; then
      record "tls-$d" "Certificat TLS $d" fail "nu am putut citi certificatul de la $d:443" 1
      continue
    fi
    days=$(( (end_ep - NOW) / 86400 ))
    if [ "$days" -lt 14 ]; then
      record "tls-$d" "Certificat TLS $d" fail "expiră în $days zile — certbot nu a reînnoit" 1
    else
      record "tls-$d" "Certificat TLS $d" ok
    fi
  done
}

run_daily() {
  check_docker
  check_database
  if [ "${DOCKER_OK:-0}" = "1" ]; then check_redis_jobs; fi
  check_backup_fresh
  check_tls
  if [ "$DAILY_DIGEST" = "1" ] && ! maintenance_active; then
    local subj
    if [ "$PROBLEMS" -eq 0 ]; then subj="Raport zilnic: totul OK"; else subj="Raport zilnic: $PROBLEMS probleme"; fi
    ops_send_mail "[StrawBoss][$HOST_LABEL] $subj" \
      "$(printf 'Verificările zilnice (%s UTC):\n\n%s\nDacă acest email NU mai vine dimineața, monitorul sau VM-ul sunt căzute.\n' \
        "$(date -u '+%Y-%m-%d %H:%M')" "$DIGEST")" || MAIL_FAILED=1
  fi
}

# ---------------------------------------------------------------------------
# Moduri auxiliare
# ---------------------------------------------------------------------------
do_test_alert() {
  ops_log "trimit un email de probă..."
  if ! ops_mail_configured && [ "${OPS_DRY_RUN:-0}" != "1" ]; then
    ops_log "lipsesc din .env: $(ops_mail_missing)"
    ops_log "RESEND_API_KEY/RESEND_FROM sunt cele ale aplicației; MONITOR_ALERT_TO e destinatarul alertelor (virgulă între mai multe)"
    exit 2
  fi
  if ops_send_mail "[StrawBoss][$HOST_LABEL] TEST alertă monitor" \
       "$(printf 'Acesta este un email de probă al monitorului StrawBoss.\nDacă îl vezi, alertele ajung.\nGazdă: %s\nOra (UTC): %s\n' "$HOST_LABEL" "$(date -u '+%Y-%m-%d %H:%M:%S')")"; then
    ops_log "OK — emailul de probă a fost trimis (sau afișat, la --dry-run)"
  else
    ops_log "EȘEC la trimiterea emailului de probă"
    exit 1
  fi
}

do_maintenance() {
  local f="$STATE_DIR/MAINTENANCE"
  case "$MAINT_ARG" in
    off|0|'') rm -f "$f"; ops_log "mentenanță oprită — alertele sunt active"; return ;;
    *[!0-9]*) ops_die "folosește: --maintenance <minute>|off" 64 ;;
  esac
  printf '%s\n' $((NOW + MAINT_ARG * 60)) >"$f"
  ops_log "alertele sunt suprimate $MAINT_ARG min (până la $(date -d "@$((NOW + MAINT_ARG * 60))" '+%H:%M' 2>/dev/null || echo '?'))"
}

do_status() {
  local f key st fails since
  printf '%-34s %-6s %-5s %s\n' VERIFICARE STARE EȘEC DETALIU
  for f in "$STATE_DIR"/*.state; do
    [ -f "$f" ] || continue
    key="$(basename "$f" .state)"
    st="$(sed -n 's/^status=//p' "$f")"; fails="$(sed -n 's/^fails=//p' "$f")"
    printf '%-34s %-6s %-5s %s\n' "$key" "$st" "$fails" "$(sed -n 's/^msg=//p' "$f")"
  done
  if maintenance_active; then echo "(mentenanță activă până la $(date -d "@$(head -n1 "$STATE_DIR/MAINTENANCE")" '+%H:%M'))"; fi
  since="$(cat "$STATE_DIR/nginx-last-ts" 2>/dev/null || true)"
  [ -z "$since" ] || echo "(ultima citire a logului nginx: $(date -d "@$since" '+%H:%M:%S'))"
}

# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
case "$MODE" in
  test-alert)  do_test_alert; exit 0 ;;
  maintenance) do_maintenance; exit 0 ;;
  status)      do_status; exit 0 ;;
esac

ops_lock "$STATE_DIR/lock-$MODE"

if [ "$MODE" = "daily" ]; then run_daily; else run_minute; fi

if [ "$MAIL_FAILED" -ne 0 ]; then
  ops_log "unele alerte NU au putut fi trimise prin email (vezi mesajele de mai sus)"
  exit 3
fi
exit 0
