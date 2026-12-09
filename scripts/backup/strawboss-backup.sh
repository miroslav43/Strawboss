#!/usr/bin/env bash
# ============================================================================
# strawboss-backup.sh — backup local cifrat (restic) al stării de pe VM (F22).
#
# Ce NU e acoperit aici: baza de date (e pe Supabase, cu backup-urile ei) și
# imaginile Docker (se reconstruiesc din git). Ce e acoperit — tot ce există DOAR
# pe discul acestui VM:
#   - uploads/            documente de transport, CMR, semnături, APK-uri
#   - .env*               secretele aplicației (fără *.example)
#   - fișierul de service-account Firebase (FIREBASE_SERVICE_ACCOUNT_FILE)
#   - nginx/conf.d        vhost-urile + .htpasswd, nginx/docker-entrypoint.sh
#   - volumul letsencrypt certificatele TLS (calea o dă `docker volume inspect`)
#   - dump.rdb din volumul Redis (copia EXISTENTĂ; nu se trimite nicio comandă
#     de scriere/BGSAVE către Redis — Redis rescrie fișierul atomic, prin rename)
#   - apps/mobile/android/app/debug.keystore (cheia OTA — dacă o pierzi, toată
#     flota trebuie re-instalată manual)
#
# Limită asumată: repo-ul e LOCAL (/srv/backups/restic), pe același disc. NU
# supraviețuiește pierderii discului/VM-ului. Recomandare: snapshot-uri la
# furnizorul VM-ului + păstrarea parolei restic ÎN AFARA VM-ului.
#
# Rulează ca root (volumele Docker sunt în /var/lib/docker, doar root le citește):
#   sudo ./scripts/backup/strawboss-backup.sh            backup + forget --prune (+ check duminica)
#   sudo ./scripts/backup/strawboss-backup.sh init       doar inițializează repo-ul
#   sudo ./scripts/backup/strawboss-backup.sh check      restic check (metadate + 1/12 din date)
#   sudo ./scripts/backup/strawboss-backup.sh status     lista snapshot-urilor
#   --dry-run                                            ce s-ar salva, fără scriere
#
# Configurare (în .env sau Environment=):
#   RESTIC_PASSWORD_FILE   OBLIGATORIU — fișier cu parola repo-ului, în AFARA repo-ului
#                          git, mod 0400/0600, deținut de root.
#   RESTIC_REPOSITORY      implicit /srv/backups/restic
#   BACKUP_STATUS_FILE     implicit /srv/backups/.strawboss-backup.status (citit de monitor)
#   BACKUP_EXCLUDE_APKS    1 = exclude uploads/apks (3,4 GB regenerabile). Implicit 0.
#   BACKUP_LE_VOLUME / BACKUP_REDIS_VOLUME  implicit strawboss_letsencrypt / strawboss-app_redis-data
# ============================================================================
set -uo pipefail

OPS_TAG="backup"
# shellcheck source=scripts/ops/_ops-lib.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/../ops/_ops-lib.sh"

ACTION="backup"
DRY=0
for a in "$@"; do
  case "$a" in
    backup|init|check|status) ACTION="$a" ;;
    --dry-run) DRY=1; export OPS_DRY_RUN=1 ;;
    -h|--help) sed -n '2,38p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) ops_die "argument necunoscut: $a" 64 ;;
  esac
done

REPO="$(ops_env_get RESTIC_REPOSITORY /srv/backups/restic)"
PWFILE="$(ops_env_get RESTIC_PASSWORD_FILE)"
STATUS_FILE="$(ops_env_get BACKUP_STATUS_FILE /srv/backups/.strawboss-backup.status)"
LE_VOLUME="$(ops_env_get BACKUP_LE_VOLUME strawboss_letsencrypt)"
REDIS_VOLUME="$(ops_env_get BACKUP_REDIS_VOLUME strawboss-app_redis-data)"
EXCLUDE_APKS="$(ops_env_get BACKUP_EXCLUDE_APKS 0)"
STATE_DIR="${STRAWBOSS_BACKUP_STATE:-/var/lib/strawboss-backup}"
HOST_LABEL="$(ops_env_get MONITOR_HOST_LABEL "$(hostname -s 2>/dev/null || echo vm)")"

# ---------------------------------------------------------------------------
# Stare + notificare
# ---------------------------------------------------------------------------
write_status() { # ok|warn|fail MESAJ [snapshot]
  local st="$1" msg="$2" snap="${3:-}" dir tmp
  dir="$(dirname "$STATUS_FILE")"
  [ "$DRY" = "1" ] && return 0
  mkdir -p "$dir" 2>/dev/null || return 0
  tmp="$STATUS_FILE.$$"
  {
    printf 'status=%s\nts=%s\nsnapshot=%s\nmsg=%s\n' "$st" "$(date +%s)" "$snap" "$(ops_clip "$msg" 240)"
    # păstrează data ultimului test de restaurare (o scrie strawboss-restore-test.sh)
    grep '^restore_test_ts=' "$STATUS_FILE" 2>/dev/null || true
  } >"$tmp" && chmod 0644 "$tmp" && mv "$tmp" "$STATUS_FILE"
}

fail() { # MESAJ [cod]
  ops_log "EȘEC: $1"
  write_status fail "$1"
  ops_send_mail "[StrawBoss][$HOST_LABEL] ALERTĂ: backup-ul restic a eșuat" \
    "$(printf 'Backup-ul restic de pe VM a eșuat.\n\nMotiv: %s\nOra (UTC): %s\n\nDiagnostic: sudo journalctl -u strawboss-backup.service -n 100\n' "$1" "$(date -u '+%Y-%m-%d %H:%M:%S')")" || true
  exit "${2:-1}"
}

# ---------------------------------------------------------------------------
# Precondiții (cu explicații: scriptul e rulat de un om, prima dată, fără restic)
# ---------------------------------------------------------------------------
if ! ops_have restic; then
  cat >&2 <<EOF
restic NU este instalat pe acest VM. Backup-ul nu poate rula.
  Instalare (Ubuntu/Debian):   sudo apt-get update && sudo apt-get install -y restic
  Apoi:                        restic version
EOF
  exit 2
fi

if [ "$(id -u)" -ne 0 ]; then
  ops_die "rulează ca root (sudo): volumele Docker din /var/lib/docker și fișierele deținute de uid 100 nu se pot citi altfel" 2
fi

if [ -z "$PWFILE" ]; then
  cat >&2 <<EOF
RESTIC_PASSWORD_FILE nu e setat (nici în mediu, nici în .env).
  Creează parola o singură dată, în afara repo-ului git:
    sudo install -d -m 0700 /root/.config/strawboss
    sudo sh -c 'umask 077; openssl rand -base64 36 > /root/.config/strawboss/restic-password'
    sudo chmod 0400 /root/.config/strawboss/restic-password
  apoi în .env:   RESTIC_PASSWORD_FILE=/root/.config/strawboss/restic-password
  IMPORTANT: copiază parola ÎN AFARA VM-ului (manager de parole). Fără ea, backup-ul nu se poate deschide;
  iar dacă VM-ul se pierde, repo-ul local se pierde odată cu parola.
EOF
  exit 2
fi
[ -s "$PWFILE" ] || ops_die "RESTIC_PASSWORD_FILE=$PWFILE nu există sau e gol" 2
case "$(cd "$(dirname "$PWFILE")" 2>/dev/null && pwd)/" in
  "$STRAWBOSS_ROOT"/*) ops_die "parola restic ($PWFILE) e în interiorul repo-ului $STRAWBOSS_ROOT — mut-o în afară (risc de commit accidental)" 2 ;;
esac
pw_mode="$(stat -c %a "$PWFILE" 2>/dev/null || echo 000)"
case "$pw_mode" in
  400|600|440|640) ;;
  *) ops_log "ATENȚIE: $PWFILE are modul $pw_mode — rulează: sudo chmod 0400 $PWFILE" ;;
esac

export RESTIC_REPOSITORY="$REPO" RESTIC_PASSWORD_FILE="$PWFILE"
export RESTIC_CACHE_DIR="${RESTIC_CACHE_DIR:-/var/cache/restic}"

mkdir -p "$STATE_DIR" 2>/dev/null || true
ops_lock "$STATE_DIR/backup.lock"

# ---------------------------------------------------------------------------
# Repo
# ---------------------------------------------------------------------------
repo_ready() { restic cat config >/dev/null 2>&1; }

init_repo() {
  if repo_ready; then ops_log "repo existent: $REPO"; return 0; fi
  if [ -e "$REPO" ] && [ -n "$(ls -A "$REPO" 2>/dev/null)" ]; then
    fail "repo-ul $REPO există și nu e gol, dar nu se poate deschide cu parola din $PWFILE (parolă greșită sau repo corupt) — NU îl reinițializez"
  fi
  mkdir -p "$REPO" && chmod 0700 "$REPO" || fail "nu pot crea $REPO"
  ops_log "inițializez repo-ul restic în $REPO"
  restic init || fail "restic init a eșuat"
}

if [ "$ACTION" = "init" ]; then init_repo; exit 0; fi

# ---------------------------------------------------------------------------
# Ce se salvează
# ---------------------------------------------------------------------------
PATHS=()
EXCLUDES=(--exclude-caches)
[ "$EXCLUDE_APKS" = "1" ] && EXCLUDES+=(--exclude "$STRAWBOSS_ROOT/uploads/apks")

add_path() { # CALE [obligatoriu]
  if [ -e "$1" ]; then PATHS+=("$1"); return 0; fi
  if [ "${2:-}" = "required" ]; then fail "calea obligatorie lipsește: $1"; fi
  ops_log "atenție: $1 nu există — sar peste"
}

collect_paths() {
  local f sa
  add_path "$STRAWBOSS_ROOT/uploads" required
  for f in "$STRAWBOSS_ROOT"/.env "$STRAWBOSS_ROOT"/.env.*; do
    [ -f "$f" ] || continue
    case "$f" in *.example) continue ;; esac
    PATHS+=("$f")
  done
  [ -f "$STRAWBOSS_ROOT/.env" ] || fail "lipsește $STRAWBOSS_ROOT/.env"

  sa="$(ops_env_get FIREBASE_SERVICE_ACCOUNT_FILE)"
  # .env poate conține calea din container (/app/firebase-sa.json): atunci fișierul
  # de pe gazdă e cel montat în docker-stack.yml.
  if [ -z "$sa" ] || [ ! -f "$sa" ]; then
    sa="$(ls "$STRAWBOSS_ROOT"/*firebase-adminsdk*.json 2>/dev/null | head -n 1)"
  fi
  if [ -n "$sa" ] && [ -f "$sa" ]; then PATHS+=("$sa"); else ops_log "atenție: nu găsesc fișierul de service-account Firebase"; fi

  add_path "$STRAWBOSS_ROOT/nginx/conf.d" required
  add_path "$STRAWBOSS_ROOT/nginx/docker-entrypoint.sh"
  add_path "$STRAWBOSS_ROOT/apps/mobile/android/app/debug.keystore"

  # Volume Docker: calea reală vine din `docker volume inspect` (nu se presupune).
  local le_mp redis_mp
  le_mp="$(docker volume inspect "$LE_VOLUME" --format '{{.Mountpoint}}' 2>/dev/null || true)"
  if [ -n "$le_mp" ] && [ -d "$le_mp" ]; then PATHS+=("$le_mp"); else ops_log "atenție: volumul $LE_VOLUME nu poate fi citit"; fi
  redis_mp="$(docker volume inspect "$REDIS_VOLUME" --format '{{.Mountpoint}}' 2>/dev/null || true)"
  if [ -n "$redis_mp" ] && [ -f "$redis_mp/dump.rdb" ]; then
    PATHS+=("$redis_mp/dump.rdb")     # doar fișierul final, nu temp-*.rdb
  else
    ops_log "atenție: nu există dump.rdb în volumul $REDIS_VOLUME"
  fi
}

# ---------------------------------------------------------------------------
# Backup
# ---------------------------------------------------------------------------
do_backup() {
  local rc started snap out
  if [ "$DRY" = "1" ] && ! repo_ready; then
    ops_log "dry-run: repo-ul $REPO nu există încă (nu îl creez); iată ce s-ar salva:"
    collect_paths
    printf '  %s\n' "${PATHS[@]}"
    return 0
  fi
  init_repo
  collect_paths
  started="$(date +%s)"
  ops_log "salvez ${#PATHS[@]} căi în $REPO"
  local dry_flag=()
  [ "$DRY" = "1" ] && dry_flag=(--dry-run)
  # ${arr[@]+...}: an empty array must not trip `set -u` on older bash (< 4.4).
  restic backup --tag strawboss "${EXCLUDES[@]}" ${dry_flag[@]+"${dry_flag[@]}"} -- "${PATHS[@]}"
  rc=$?
  # 3 = „unele fișiere nu au putut fi citite", dar snapshot-ul s-a creat
  if [ "$rc" -ne 0 ] && [ "$rc" -ne 3 ]; then fail "restic backup a întors codul $rc"; fi
  if [ "$DRY" = "1" ]; then ops_log "dry-run încheiat"; return 0; fi

  snap="$(restic snapshots --latest 1 --group-by host,tags --tag strawboss --json 2>/dev/null | sed -n 's/.*"short_id":"\([0-9a-f]*\)".*/\1/p' | tail -n 1)"

  ops_log "aplic retenția: 7 zilnice / 4 săptămânale / 6 lunare"
  # --group-by host,tags: implicit `host,paths` ar face câte un grup per combinație de
  # căi, iar lista de căi se schimbă (un .env.* nou, SA mutat, dump.rdb sau keystore
  # lipsă/apărut). Grupul vechi nu mai primește snapshot-uri noi și și-ar păstra
  # 7+4+6 la nesfârșit -> repo-ul n-ar mai fi mărginit. Toate snapshot-urile noastre au
  # același host și tag, deci formează UN singur grup, oricum ar varia căile.
  restic forget --tag strawboss --group-by host,tags --keep-daily 7 --keep-weekly 4 --keep-monthly 6 --prune \
    || { out="forget --prune a eșuat"; ops_log "$out"; rc=9; }

  # Verificare săptămânală (duminica): metadate + un subset rotativ de 1/12 din date,
  # deci tot repo-ul e citit integral o dată la ~12 săptămâni.
  if [ "$(date +%u)" = "7" ]; then
    run_check || rc=9
  fi

  if [ "$rc" -eq 0 ]; then
    write_status ok "backup reușit în $(( $(date +%s) - started )) s" "$snap"
    ops_log "backup reușit (snapshot ${snap:-?})"
  else
    write_status warn "backup creat (snapshot ${snap:-?}) dar cu avertismente (cod $rc)" "$snap"
    ops_send_mail "[StrawBoss][$HOST_LABEL] ATENȚIE: backup cu avertismente" \
      "$(printf 'Backup-ul restic a creat snapshot-ul %s, dar cu avertismente (cod %s: fișiere necitibile, forget sau check).\nVezi: sudo journalctl -u strawboss-backup.service -n 100\n' "${snap:-?}" "$rc")" || true
  fi
}

run_check() {
  local part
  part=$(( (10#$(date +%V) % 12) + 1 ))
  ops_log "restic check (metadate + subset ${part}/12 din date)"
  restic check --read-data-subset="${part}/12"
}

case "$ACTION" in
  backup) do_backup ;;
  check)  init_repo; run_check || fail "restic check a găsit probleme"; ops_log "check OK" ;;
  status) restic snapshots --tag strawboss ;;
esac
exit 0
