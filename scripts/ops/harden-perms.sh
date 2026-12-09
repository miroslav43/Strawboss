#!/usr/bin/env bash
# ============================================================================
# harden-perms.sh — permisiuni pe secretele de pe host (F24).
#
# DRY-RUN IMPLICIT: afișează ce ar schimba. Cu --apply, schimbă.
# Idempotent: a doua rulare nu mai găsește nimic de făcut.
#
#   ./scripts/ops/harden-perms.sh              # doar raport
#   ./scripts/ops/harden-perms.sh --apply      # aplică (partea de chown cere root)
#   ./scripts/ops/harden-perms.sh --root /srv/apps/Strawboss
#
# Ce face:
#   .env, .env.* (fără *.example)  ->  mod 600 (+ elimină ACL-urile cu utilizatori numiți)
#   service-account Firebase       ->  proprietar uid 100 (appuser din imagine) + mod 0400
# Ce doar RAPORTEAZĂ (decizie umană): membrii grupului docker (root-echivalent),
# containerele care montează tot repo-ul (pot citi .env) și modul fișierelor
# nginx/conf.d/.htpasswd*.
#
# .htpasswd* NU se strânge la 640: `auth_basic_user_file` se citește la FIECARE cerere de
# către worker-ul nginx (utilizator `nginx`, nu root, nu miro). Un fișier miro:miro 640 ar
# da 500 pe vhost-ul cu autentificare (staging.administrativo.ro). Conține doar hash-uri.
#
# DE CE chown ÎNAINTEA chmod 0400 pe service-account: backend-ul rulează ca uid 100 și
# citește fișierul montat read-only. Un fișier root:root cu 0400 l-ar închide în fața
# containerului (FCM dezactivat în tăcere). De aceea fișierul se aduce întâi la
# uid 100, abia apoi se strânge modul. Ca non-root, scriptul NU face chmod 0400 pe un
# fișier care nu e al lui uid 100 — afișează comenzile sudo de rulat.
# ============================================================================
set -uo pipefail

OPS_TAG="harden-perms"
_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/_lib.sh
source "$_SELF_DIR/../_lib.sh"
# shellcheck source=scripts/ops/_ops-lib.sh
source "$_SELF_DIR/_ops-lib.sh"

APPLY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --root)  STRAWBOSS_ROOT="${2:?--root cere o cale}"; STRAWBOSS_ENV_FILE="$STRAWBOSS_ROOT/.env"; shift ;;
    -h|--help) sed -n '2,28p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) ops_die "argument necunoscut: $1" 64 ;;
  esac
  shift
done

IS_ROOT=0; [ "$(id -u)" -eq 0 ] && IS_ROOT=1
CHANGES=0      # lucruri de schimbat (dry-run) sau schimbate (--apply)
MANUAL=()      # comenzi pe care le rulează omul cu sudo

if [ "$APPLY" = "1" ]; then header "Permisiuni secrete (APLIC)"; else header "Permisiuni secrete (dry-run — nimic nu se schimbă; adaugă --apply)"; fi
info "Rădăcină: $STRAWBOSS_ROOT"

# set_mode CALE MOD — chmod doar dacă fișierul e al utilizatorului curent sau suntem root
set_mode() {
  local f="$1" want="$2" cur owner_uid
  cur="$(_stat_mode "$f")"
  if [ "$cur" = "$want" ]; then _ok "$f" "mod $cur (ok)"; return 0; fi
  CHANGES=$((CHANGES + 1))
  owner_uid="$(_stat_owner "$f" | cut -d: -f1)"
  if [ "$APPLY" != "1" ]; then _warn "$f" "mod $cur -> $want (dry-run)"; return 0; fi
  if [ "$IS_ROOT" = "1" ] || [ "$owner_uid" = "$(id -u)" ]; then
    if chmod "$want" "$f"; then _ok "$f" "mod $cur -> $want"; else _fail "$f" "chmod a eșuat"; fi
  else
    _warn "$f" "nu e al tău (uid $owner_uid) — rulează:"
    MANUAL+=("sudo chmod $want '$f'")
  fi
}

# strip_acl CALE — elimină intrările ACL cu nume (un user/grup numit peste mask)
strip_acl() {
  local f="$1" named
  command -v getfacl &>/dev/null || return 0
  named="$(getfacl -p -c "$f" 2>/dev/null | grep -E '^(user|group):[^:]+:' || true)"
  [ -n "$named" ] || return 0
  CHANGES=$((CHANGES + 1))
  if [ "$APPLY" != "1" ]; then _warn "$f" "are ACL cu utilizatori/grupuri numite (dry-run: setfacl -b)"; return 0; fi
  if setfacl -b "$f" 2>/dev/null; then _ok "$f" "ACL eliminat"; else MANUAL+=("sudo setfacl -b '$f'"); fi
}

section "Fișiere .env"
found_env=0
for f in "$STRAWBOSS_ROOT"/.env "$STRAWBOSS_ROOT"/.env.*; do
  [ -f "$f" ] || continue
  case "$f" in *.example) continue ;; esac
  found_env=1
  strip_acl "$f"
  set_mode "$f" 600
done
[ "$found_env" = "1" ] || warn "nu există $STRAWBOSS_ROOT/.env"

section "Service-account Firebase"
sa="$(ops_env_get FIREBASE_SERVICE_ACCOUNT_FILE)"
if [ -z "$sa" ] || [ ! -f "$sa" ]; then
  sa="$(ls "$STRAWBOSS_ROOT"/*firebase-adminsdk*.json 2>/dev/null | head -n 1)"
fi
if [ -z "$sa" ] || [ ! -f "$sa" ]; then
  _info "service-account" "nu există pe gazdă (FCM dezactivat) — nimic de făcut"
else
  want_owner="${DOCKER_APP_UID}:${DOCKER_APP_GID}"
  cur_owner="$(_stat_owner "$sa")"; cur_mode="$(_stat_mode "$sa")"
  if [ "$cur_owner" = "$want_owner" ] && [ "$cur_mode" = "400" ]; then
    _ok "$sa" "owner $cur_owner, mod 400 (ok)"
  else
    CHANGES=$((CHANGES + 1))
    if [ "$APPLY" != "1" ]; then
      _warn "$sa" "owner $cur_owner mod $cur_mode -> $want_owner mod 400 (dry-run)"
    elif [ "$IS_ROOT" = "1" ]; then
      if chown "$want_owner" "$sa" && chmod 0400 "$sa"; then _ok "$sa" "owner $want_owner, mod 400"; else _fail "$sa" "chown/chmod a eșuat"; fi
    else
      _warn "$sa" "owner $cur_owner mod $cur_mode: schimbarea cere root. NU fac chmod 0400 înainte de chown (ar bloca backend-ul)"
      MANUAL+=("sudo chown $want_owner '$sa' && sudo chmod 0400 '$sa'")
    fi
  fi
fi

section "nginx/conf.d/.htpasswd* (doar raport — NU se modifică)"
found_ht=0
for f in "$STRAWBOSS_ROOT"/nginx/conf.d/.htpasswd*; do
  [ -f "$f" ] || continue
  found_ht=1
  # worker-ul nginx îl citește la fiecare cerere: modul trebuie să rămână lizibil pentru „other"
  _info "$f" "mod $(_stat_mode "$f") — lăsat neschimbat (citit de worker-ul nginx la fiecare cerere)"
done
[ "$found_ht" = "1" ] || _info ".htpasswd" "nu există"

section "De revizuit (doar raport)"
if command -v getent &>/dev/null; then
  _info "membri grup docker" "$(getent group docker | cut -d: -f4)  (docker = root-echivalent; scoate conturile care nu au nevoie)"
fi
if command -v docker &>/dev/null && docker ps >/dev/null 2>&1; then
  mounted=""
  while IFS= read -r cname; do
    [ -n "$cname" ] || continue
    srcs="$(docker inspect -f '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' "$cname" 2>/dev/null || true)"
    if printf '%s\n' "$srcs" | grep -qxF "$STRAWBOSS_ROOT"; then mounted="$mounted $cname"; fi
  done < <(docker ps --format '{{.Names}}')
  if [ -n "$mounted" ]; then
    _warn "containere cu tot repo-ul montat" "$mounted  (pot citi .env; montează doar subdirectorul necesar)"
  else
    _ok "containere cu tot repo-ul montat" "niciunul"
  fi
else
  _info "containere cu repo montat" "docker indisponibil — sărit"
fi

echo ""
if [ "$APPLY" != "1" ]; then
  if [ "$CHANGES" -gt 0 ]; then
    info "$CHANGES lucruri de schimbat. Rulează cu ${BOLD}--apply${NC} (partea cu chown cere sudo)."
  else
    success "Nimic de schimbat."
  fi
elif [ "${#MANUAL[@]}" -gt 0 ]; then
  warn "Rămân de rulat manual (cer root):"
  printf '    %s\n' "${MANUAL[@]}"
else
  success "Permisiuni aplicate ($CHANGES schimbări)."
fi
exit 0
