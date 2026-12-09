#!/usr/bin/env bash
# ============================================================================
# docker-cleanup.sh — igiena Docker pe VM (F128).
#
# DRY-RUN IMPLICIT: listează ce ar șterge. Cu --apply, șterge.
#
#   ./scripts/ops/docker-cleanup.sh                 # raport
#   ./scripts/ops/docker-cleanup.sh --apply         # curăță
#   ./scripts/ops/docker-cleanup.sh --keep 5        # păstrează ultimele 5 tag-uri (implicit 3)
#
# Ce face:
#   1. containere cu starea `dead` (ex. „rw layer snapshot not found") -> docker rm -f.
#      Dacă Docker refuză, scriptul spune de ce; uneori e nevoie de root sau de restart
#      dockerd (care, fără live-restore, repornește TOT — vezi ops/REBOOT-RUNBOOK.md).
#   2. imagini strawboss-backend / strawboss-admin mai vechi de ultimele N tag-uri.
#
# Ce NU șterge niciodată:
#   - tag-ul `latest` și orice tag folosit de un container sau de un serviciu Swarm,
#   - tag-ul din PreviousSpec al serviciilor (ținta lui `docker service rollback`),
#   - imaginile altor aplicații de pe VM (se atinge doar strawboss-backend/admin).
# Nu rulează `docker system prune`, nu atinge volume sau rețele.
# ============================================================================
set -uo pipefail

OPS_TAG="docker-cleanup"
_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=scripts/_lib.sh
source "$_SELF_DIR/../_lib.sh"

APPLY=0
KEEP=3
while [ $# -gt 0 ]; do
  case "$1" in
    --apply) APPLY=1 ;;
    --keep)  KEEP="${2:?--keep cere un număr}"; shift ;;
    -h|--help) sed -n '2,23p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) error "argument necunoscut: $1"; exit 64 ;;
  esac
  shift
done
case "$KEEP" in ''|*[!0-9]*) error "--keep trebuie să fie un număr"; exit 64 ;; esac
[ "$KEEP" -ge 1 ] || { error "--keep trebuie să fie >= 1"; exit 64; }

require_cmd docker
docker ps >/dev/null 2>&1 || { error "nu pot vorbi cu Docker (drepturi? daemon oprit?)"; exit 1; }

if [ "$APPLY" = "1" ]; then header "Curățenie Docker (APLIC)"; else header "Curățenie Docker (dry-run — adaugă --apply)"; fi

# ---------------------------------------------------------------------------
# 1. Containere dead
# ---------------------------------------------------------------------------
section "Containere dead"
dead="$(docker ps -a --filter status=dead --format '{{.ID}} {{.Names}}' 2>/dev/null)"
if [ -z "$dead" ]; then
  _ok "containere dead" "niciunul"
else
  while read -r id name; do
    [ -n "$id" ] || continue
    if [ "$APPLY" != "1" ]; then _warn "$name" "($id) ar fi șters (dry-run)"; continue; fi
    if out="$(docker rm -f "$id" 2>&1)"; then _ok "$name" "șters"; else _fail "$name" "docker rm a eșuat: $(echo "$out" | head -n 1)"; fi
  done <<<"$dead"
fi

# ---------------------------------------------------------------------------
# 2. Imagini vechi strawboss-*
# ---------------------------------------------------------------------------
# Tag-uri de păstrat obligatoriu: folosite acum + ținta rollback-ului.
protected="$(
  {
    # containerele `dead` nu mai țin o imagine „în uz" (ele se șterg la pasul 1)
    docker ps -a --format '{{.Image}}|{{.State}}' 2>/dev/null | awk -F'|' '$2 != "dead" {print $1}'
    for svc in $(docker service ls --format '{{.Name}}' 2>/dev/null); do
      docker service inspect "$svc" --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' 2>/dev/null
      docker service inspect "$svc" --format '{{if .PreviousSpec}}{{.PreviousSpec.TaskTemplate.ContainerSpec.Image}}{{end}}' 2>/dev/null
    done
  } | sed -E 's/@sha256:[0-9a-f]+$//' | sort -u
)"

for repo in strawboss-backend strawboss-admin; do
  section "Imagini $repo (se păstrează ultimele $KEEP + cele protejate)"
  # `docker image ls` e deja sortat de la cea mai nouă la cea mai veche.
  tags="$(docker image ls "$repo" --format '{{.Tag}} {{.ID}} {{.Size}} {{.CreatedSince}}' 2>/dev/null | grep -v '^<none>' || true)"
  if [ -z "$tags" ]; then _info "$repo" "nicio imagine"; continue; fi
  n=0
  while read -r tag id size since; do
    [ -n "$tag" ] || continue
    ref="$repo:$tag"
    n=$((n + 1))
    if [ "$tag" = "latest" ]; then _info "$ref" "latest — păstrat ($size)"; n=$((n - 1)); continue; fi
    if printf '%s\n' "$protected" | grep -qxF "$ref"; then _ok "$ref" "folosit / țintă de rollback — păstrat ($size, $since)"; continue; fi
    if [ "$n" -le "$KEEP" ]; then _ok "$ref" "printre ultimele $KEEP — păstrat ($size, $since)"; continue; fi
    if [ "$APPLY" != "1" ]; then _warn "$ref" "ar fi șters ($size, $since) (dry-run)"; continue; fi
    if out="$(docker rmi "$ref" 2>&1)"; then _ok "$ref" "șters ($size)"; else _warn "$ref" "nu s-a șters: $(echo "$out" | head -n 1)"; fi
  done <<<"$tags"
done

echo ""
if [ "$APPLY" != "1" ]; then
  info "Dry-run încheiat. Rulează cu ${BOLD}--apply${NC} pentru a șterge."
else
  success "Curățenie terminată. Spațiu: $(docker system df --format '{{.Type}} {{.Size}} (recuperabil {{.Reclaimable}})' 2>/dev/null | tr '\n' ';')"
fi
exit 0
