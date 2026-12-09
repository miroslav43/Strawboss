#!/usr/bin/env bash
# ============================================================================
# docker.sh — Docker and SSL commands
# ============================================================================

# @section "Docker"

_ssl_init() {
  info "Starting nginx for ACME HTTP-01 challenge..."
  docker compose up -d nginx
  sleep 2

  docker compose run --rm --entrypoint sh certbot -c \
    "rm -rf /etc/letsencrypt/live/nortiauno.com /etc/letsencrypt/archive/nortiauno.com" \
    2>/dev/null || true

  info "Requesting Let's Encrypt certificate..."
  docker compose run --rm --entrypoint certbot certbot certonly \
    --webroot \
    -w /var/www/certbot \
    -d nortiauno.com \
    -d www.nortiauno.com \
    --agree-tos \
    --no-eff-email \
    ${CERTBOT_EMAIL:+--email "$CERTBOT_EMAIL"}

  info "Reloading nginx with the new certificate..."
  docker compose exec nginx nginx -s reload
  success "SSL certificate issued — https://nortiauno.com is live."
}

_certs_exist() {
  docker compose run --rm --entrypoint="" certbot \
    test -f /etc/letsencrypt/renewal/nortiauno.com.conf 2>/dev/null
}

# @cmd docker:build "Build Docker images"
cmd_docker__build() {
  header "Building Docker images"
  require_cmd docker
  _load_env
  docker compose build "$@"
  success "Docker images built."
}

# @cmd docker:up "Start Docker services [svc...]"
cmd_docker__up() {
  header "Starting Docker services"
  require_cmd docker
  _ensure_env
  _ensure_docker_volume_perms
  docker compose up -d "$@"
  success "Docker services started."
}

# @cmd docker:fix-volume-perms "Fix logs/ + uploads/ ownership for Docker (appuser UID 100)"
cmd_docker__fix__volume__perms() {
  header "Docker volume permissions"
  _ensure_docker_volume_perms
  success "logs/ and uploads/ are owned by UID ${DOCKER_APP_UID} (container appuser)."
  if id "${STRAWBOSS_DEV_USER:-miro}" &>/dev/null && command -v setfacl &>/dev/null; then
    info "ACL grants ${STRAWBOSS_DEV_USER:-miro} read/write on new files under logs/ and uploads/."
  fi
  if docker compose ps --status running backend 2>/dev/null | grep -q backend; then
    info "Restarting backend to pick up log file handles..."
    docker compose restart backend
  fi
}

# @cmd docker:down "Stop Docker services [svc...]"
cmd_docker__down() {
  header "Stopping Docker services"
  require_cmd docker
  docker compose down "$@"
  success "Docker services stopped."
}

# @cmd docker:logs "Tail Docker service logs [svc...]"
cmd_docker__logs() {
  require_cmd docker
  docker compose logs -f "$@"
}

# @cmd ssl:init "Issue Let's Encrypt cert for nortiauno.com"
cmd_ssl__init() {
  header "Issuing Let's Encrypt certificate"
  require_cmd docker
  _load_env
  _ssl_init
}

# ============================================================================
# Swarm — production app tier (backend ×2, admin ×1, redis ×1).
# The shared nginx + certbot stay on Compose (docker-compose.yml); only this
# app tier runs as a Swarm stack so deploys are health-gated rolling updates
# with zero downtime. See docker-stack.yml.
# ============================================================================

# @section "Swarm"

STRAWBOSS_STACK="strawboss-app"
STRAWBOSS_OVERLAY="strawboss-net"

# Ensure this node is a Swarm manager, the attachable overlay exists, and the
# (Compose) nginx is attached to it so it can reach the Swarm service VIPs.
# Idempotent — safe to run on every deploy.
_ensure_swarm() {
  if [ "$(docker info --format '{{.Swarm.LocalNodeState}}' 2>/dev/null)" != "active" ]; then
    info "Initializing Docker Swarm (single-node)..."
    docker swarm init --advertise-addr 127.0.0.1 >/dev/null
    success "Swarm initialized."
  fi
  if ! docker network inspect "$STRAWBOSS_OVERLAY" >/dev/null 2>&1; then
    info "Creating attachable overlay '$STRAWBOSS_OVERLAY'..."
    docker network create --driver overlay --attachable "$STRAWBOSS_OVERLAY" >/dev/null
    success "Overlay '$STRAWBOSS_OVERLAY' created."
  fi
  if docker ps --format '{{.Names}}' | grep -q '^strawboss-nginx-1$' \
     && ! docker inspect strawboss-nginx-1 \
          --format '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}' \
          | grep -q "$STRAWBOSS_OVERLAY"; then
    info "Attaching nginx to '$STRAWBOSS_OVERLAY'..."
    docker network connect "$STRAWBOSS_OVERLAY" strawboss-nginx-1 || true
  fi
}

# ---------------------------------------------------------------------------
# Git-clean guard + image tag (F19/F21).
#
# Images are tagged with the git short-sha and Swarm runs `<sha>`. Two failure modes
# this closes:
#   - a dirty tree built under the sha of HEAD: the tag LIES about what is inside
#     (F19: three untracked report tabs went live under a tag that did not contain
#     them) and a later "same sha" deploy is a silent Swarm no-op;
#   - `:latest` pointing at an old image while the stack default was `:latest`.
# So: IMAGE_TAG is ALWAYS the git short-sha (no `latest` fallback), a dirty tree is
# refused unless --allow-dirty (then the tag is `<sha>-dirty-<timestamp>`, never
# `:latest`), and `:latest` is re-pointed only AFTER the rollout converged.
# ---------------------------------------------------------------------------

# Paths that end up INSIDE the images (build inputs: what the Dockerfiles COPY, plus the
# Dockerfiles themselves). BOTH the dirty check and the build fingerprint look ONLY at
# these. Anything else in the shared tree - docs, notes, PDFs, an edit by a concurrent
# session or a commit by the auto-commit routine - never enters an image, so it must
# neither block `prod` nor abort a multi-minute build (and throw the images away).
_BUILD_INPUT_PATHS=(apps/admin-web packages backend Dockerfile.backend Dockerfile.admin
                    package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json
                    tsconfig.json turbo.json .npmrc)

# Prints one line per dirty build-input entry (empty output = clean): tracked changes
# (modified/deleted/staged) and untracked, non-ignored files under the build inputs.
_git_dirty_entries() {
  git -C "$STRAWBOSS_ROOT" status --porcelain --untracked-files=no -- "${_BUILD_INPUT_PATHS[@]}" 2>/dev/null
  git -C "$STRAWBOSS_ROOT" ls-files --others --exclude-standard -- "${_BUILD_INPUT_PATHS[@]}" 2>/dev/null \
    | sed 's/^/?? /'
}

# Hash of (the build-input tree entries AT HEAD) + (the dirty build-input entries):
# detects a build input moving during a build (an editor, or a commit that touches the
# inputs, while docker builds). A commit that touches only docs changes HEAD but not this
# fingerprint, so it no longer aborts a deploy. `ls-tree` (not `rev-parse HEAD:<path>`)
# because some listed paths (tsconfig.json, .npmrc) may not exist at HEAD.
_git_fingerprint() {
  local inputs dirty
  inputs="$(git -C "$STRAWBOSS_ROOT" ls-tree HEAD -- "${_BUILD_INPUT_PATHS[@]}" 2>/dev/null)" || return 1
  [ -n "$inputs" ] || return 1
  dirty="$(_git_dirty_entries | LC_ALL=C sort)"
  printf '%s\n--\n%s\n' "$inputs" "$dirty" | { sha256sum 2>/dev/null || shasum -a 256; } | awk '{print $1}'
}

# Decide the image tag; refuses a dirty tree. Sets STRAWBOSS_IMAGE_TAG and
# STRAWBOSS_TAG_DIRTY (0|1). $1 = "allow" to accept a dirty tree.
_resolve_image_tag() {
  local allow="${1:-}" sha dirty
  sha="$(git -C "$STRAWBOSS_ROOT" rev-parse --short HEAD 2>/dev/null)" || {
    error "Not a git checkout (or no commits) — cannot derive IMAGE_TAG. A deploy needs a git short-sha tag."
    return 1
  }
  dirty="$(_git_dirty_entries)"
  STRAWBOSS_TAG_DIRTY=0
  if [ -n "$dirty" ]; then
    if [ "$allow" != "allow" ]; then
      error "Build inputs are DIRTY — refusing to build a production image tagged with the sha of HEAD ($sha)."
      echo "$dirty" | head -n 15 | sed 's/^/      /' >&2
      [ "$(echo "$dirty" | wc -l | tr -d ' ')" -le 15 ] || echo "      ... ($(echo "$dirty" | wc -l | tr -d ' ') entries)" >&2
      error "Commit (or stash) first, so the tag matches the code. To deploy anyway: ./strawboss.sh prod --allow-dirty"
      return 1
    fi
    sha="${sha}-dirty-$(date +%Y%m%d%H%M%S)"
    STRAWBOSS_TAG_DIRTY=1
    warn "Deploying a DIRTY tree under tag $sha (--allow-dirty). :latest will NOT be moved."
  fi
  STRAWBOSS_IMAGE_TAG="$sha"
}

# Build the two app-tier images, tagged ONLY with $STRAWBOSS_IMAGE_TAG (set by
# _resolve_image_tag). `:latest` is moved after a successful rollout (see
# _wait_stack_converged). The Dockerfiles are self-contained (they install + build
# the workspace inside), so no host pnpm build is needed.
_build_prod_images() {
  local tag="$STRAWBOSS_IMAGE_TAG" before after
  header "Building app-tier images (tag: $tag)"
  before="$(_git_fingerprint)" || before=""
  docker build -f "$STRAWBOSS_ROOT/Dockerfile.backend" \
    -t "strawboss-backend:$tag" "$STRAWBOSS_ROOT"
  docker build -f "$STRAWBOSS_ROOT/Dockerfile.admin" \
    --build-arg NEXT_PUBLIC_SUPABASE_URL="$NEXT_PUBLIC_SUPABASE_URL" \
    --build-arg NEXT_PUBLIC_SUPABASE_ANON_KEY="$NEXT_PUBLIC_SUPABASE_ANON_KEY" \
    --build-arg NEXT_PUBLIC_API_URL="${NEXT_PUBLIC_API_URL:-https://nortiauno.com}" \
    -t "strawboss-admin:$tag" "$STRAWBOSS_ROOT"
  after="$(_git_fingerprint)" || after=""
  if [ "$STRAWBOSS_TAG_DIRTY" -eq 0 ] && [ "$before" != "$after" ]; then
    # The tree moved while docker was building: the images may contain files that are not
    # in the commit this tag names. Drop the tags so a mislabelled image cannot be deployed.
    docker rmi "strawboss-backend:$tag" "strawboss-admin:$tag" >/dev/null 2>&1 || true
    error "A build input changed DURING the build (files under: ${_BUILD_INPUT_PATHS[*]}). Images discarded — re-run."
    return 1
  fi
  success "Images built: strawboss-backend:$tag, strawboss-admin:$tag"
}

# Wait until backend + admin finished rolling to $1 (tag) with all replicas up, or
# fail on rollback/pause/timeout. `docker stack deploy` returns as soon as the update
# is ACCEPTED; the 30 s monitor window / auto-rollback happen afterwards.
_wait_stack_converged() {
  local tag="$1" waited=0 limit="${STRAWBOSS_DEPLOY_WAIT:-420}" svc full img state rep ok
  info "Waiting for the rollout to converge (max ${limit}s; set STRAWBOSS_DEPLOY_WAIT to change)..."
  while [ "$waited" -lt "$limit" ]; do
    ok=1
    for svc in strawboss-backend strawboss-admin; do
      full="${STRAWBOSS_STACK}_${svc}"
      # `|| true`: a transient docker error must not abort the whole deploy under `set -e`;
      # the empty value just keeps `ok=0` and the loop polls again.
      img="$(docker service inspect "$full" --format '{{.Spec.TaskTemplate.ContainerSpec.Image}}' 2>/dev/null | sed -E 's/@sha256:.*$//' || true)"
      state="$(docker service inspect "$full" --format '{{if .UpdateStatus}}{{.UpdateStatus.State}}{{end}}' 2>/dev/null || true)"
      rep="$(docker service ls --format '{{.Name}} {{.Replicas}}' 2>/dev/null | awk -v n="$full" '$1 == n {print $2}' || true)"
      case "$state" in
        rollback_started|rollback_completed|rollback_paused|paused)
          error "$full did NOT roll out (update state: $state). Swarm rolled back / paused; :latest left untouched."
          error "Inspect: ./strawboss.sh stack:status   |   docker service ps $full --no-trunc"
          return 1 ;;
        updating) ok=0 ;;
      esac
      [ "${img##*:}" = "$tag" ] || ok=0
      [ -n "$rep" ] && [ "${rep%%/*}" = "${rep#*/}" ] || ok=0
    done
    if [ "$ok" -eq 1 ]; then success "Rollout converged on $tag."; return 0; fi
    sleep 5
    waited=$((waited + 5))
  done
  error "Rollout did not converge within ${limit}s — :latest left untouched. Check: ./strawboss.sh stack:status"
  return 1
}

# @cmd stack:deploy "Build + rolling-deploy the app-tier Swarm stack [--allow-dirty]"
cmd_stack__deploy() {
  local allow=""
  for arg in "$@"; do
    case "$arg" in
      --allow-dirty) allow="allow" ;;
      *) error "Unknown option: $arg  (supported: --allow-dirty)"; return 1 ;;
    esac
  done
  header "Deploying Swarm stack '$STRAWBOSS_STACK'"
  require_cmd docker
  _load_env
  _validate_prod_env
  # Fail fast, before touching Swarm, perms or building anything.
  _resolve_image_tag "$allow" || return 1
  _ensure_swarm
  _ensure_docker_volume_perms
  _build_prod_images || return 1
  info "Rolling update (start-first, health-gated, auto-rollback)..."
  # _load_env exported the .env vars; docker stack deploy interpolates them.
  IMAGE_TAG="$STRAWBOSS_IMAGE_TAG" docker stack deploy \
    -c "$STRAWBOSS_ROOT/docker-stack.yml" --resolve-image never "$STRAWBOSS_STACK"
  docker image prune -f >/dev/null 2>&1 || true
  _wait_stack_converged "$STRAWBOSS_IMAGE_TAG" || return 1
  if [ "$STRAWBOSS_TAG_DIRTY" -eq 0 ]; then
    docker tag "strawboss-backend:$STRAWBOSS_IMAGE_TAG" strawboss-backend:latest
    docker tag "strawboss-admin:$STRAWBOSS_IMAGE_TAG" strawboss-admin:latest
    success "Re-tagged :latest -> $STRAWBOSS_IMAGE_TAG"
  fi
  success "Deployed $STRAWBOSS_IMAGE_TAG. Status: ./strawboss.sh stack:status"
}

# @cmd stack:status "Show app-tier Swarm services + tasks"
cmd_stack__status() {
  require_cmd docker
  docker stack services "$STRAWBOSS_STACK"
  echo ""
  docker stack ps "$STRAWBOSS_STACK" --no-trunc \
    --format 'table {{.Name}}\t{{.CurrentState}}\t{{.Error}}' 2>/dev/null | head -20
}

# @cmd stack:logs "Tail an app-tier service log [strawboss-backend|strawboss-admin|redis]"
cmd_stack__logs() {
  require_cmd docker
  local svc="${1:-strawboss-backend}"
  docker service logs -f "${STRAWBOSS_STACK}_${svc}"
}

# @cmd stack:rollback "Roll a service back to its previous image [backend|admin]"
cmd_stack__rollback() {
  require_cmd docker
  local svc="strawboss-${1:-backend}"
  header "Rolling back ${STRAWBOSS_STACK}_${svc}"
  docker service rollback "${STRAWBOSS_STACK}_${svc}"
}

# @cmd scale "Scale a service: ./strawboss.sh scale backend 3"
cmd_scale() {
  require_cmd docker
  local svc="${1:?usage: scale <backend|admin> <n>}"
  local n="${2:?usage: scale <backend|admin> <n>}"
  docker service scale "${STRAWBOSS_STACK}_strawboss-${svc}=${n}"
}

# @cmd stack:rm "Remove the app-tier Swarm stack (nginx/certbot stay up)"
cmd_stack__rm() {
  require_cmd docker
  header "Removing Swarm stack '$STRAWBOSS_STACK'"
  docker stack rm "$STRAWBOSS_STACK"
}

# ============================================================================
# Meteo — self-hosted Open-Meteo, its OWN Swarm stack (docker-stack.meteo.yml).
# Fully separate from strawboss-app: stack:deploy / prod never touch it.
# The backend reaches it on the overlay as http://strawboss-meteo:8080.
# ============================================================================

# @section "Meteo"

STRAWBOSS_METEO_STACK="strawboss-meteo"
# Pinned image (digest). Bump only via `meteo:update`, which canary-checks it.
STRAWBOSS_METEO_IMAGE="ghcr.io/open-meteo/open-meteo@sha256:e1517a01a061fd96e2a9017d022c5809bb51725bcd733bcbed435e7ea32dd9da"

# Request one hourly series for a fixed Banat coordinate from inside the running
# task and require NUMBERS back — an HTTP 200 with null arrays is a failure
# (the server answers 200 for models it has no data for).
_meteo_canary() {
  local cid
  cid="$(docker ps -q -f "name=${STRAWBOSS_METEO_STACK}_strawboss-meteo" | head -1)"
  if [ -z "$cid" ]; then
    error "No running ${STRAWBOSS_METEO_STACK} task."
    return 1
  fi
  local body
  body="$(docker exec "$cid" curl -fsS -m 60 \
    'http://127.0.0.1:8080/v1/forecast?latitude=45.75&longitude=21.23&models=ecmwf_ifs,icon_eu&hourly=temperature_2m&forecast_days=1' 2>&1)" || {
    error "Canary request failed: $body"
    return 1
  }
  if echo "$body" | grep -Eq '"temperature_2m_(ecmwf_ifs|icon_eu)":\[-?[0-9]'; then
    success "Canary OK — numeric series returned."
  else
    error "Canary returned no numeric data: $(echo "$body" | head -c 300)"
    return 1
  fi
}

_meteo_deploy_image() {
  local image="$1"
  _ensure_swarm
  info "Deploying $STRAWBOSS_METEO_STACK with $image"
  METEO_IMAGE="$image" docker stack deploy \
    -c "$STRAWBOSS_ROOT/docker-stack.meteo.yml" --resolve-image never "$STRAWBOSS_METEO_STACK"
  info "Waiting for the task to become healthy (first start warms the S3 cache)..."
  local i
  for i in $(seq 1 30); do
    if docker ps -f "name=${STRAWBOSS_METEO_STACK}_strawboss-meteo" --format '{{.Status}}' | grep -q '(healthy)'; then
      break
    fi
    sleep 10
  done
  _meteo_canary
}

# @cmd meteo:deploy "Deploy the self-hosted Open-Meteo stack (pinned image) + canary check"
cmd_meteo__deploy() {
  header "Deploying Meteo stack '$STRAWBOSS_METEO_STACK'"
  require_cmd docker
  docker pull "$STRAWBOSS_METEO_IMAGE" >/dev/null
  _meteo_deploy_image "$STRAWBOSS_METEO_IMAGE"
}

# @cmd meteo:update "Pull a new Open-Meteo image ref, deploy it, canary-check [ref, default :latest]"
cmd_meteo__update() {
  require_cmd docker
  local ref="${1:-ghcr.io/open-meteo/open-meteo:latest}"
  header "Updating Meteo stack to $ref"
  docker pull "$ref" >/dev/null
  local digest
  digest="$(docker image inspect "$ref" --format '{{index .RepoDigests 0}}')"
  _meteo_deploy_image "$digest" || {
    warn "Canary failed — rolling back to the pinned image."
    _meteo_deploy_image "$STRAWBOSS_METEO_IMAGE"
    return 1
  }
  warn "Pin it: set STRAWBOSS_METEO_IMAGE=\"$digest\" in scripts/06-docker.sh and commit."
}

# @cmd meteo:status "Show the Meteo stack service + canary check"
cmd_meteo__status() {
  require_cmd docker
  docker stack services "$STRAWBOSS_METEO_STACK"
  _meteo_canary
}

# @cmd meteo:logs "Tail the self-hosted Open-Meteo log"
cmd_meteo__logs() {
  require_cmd docker
  docker service logs -f "${STRAWBOSS_METEO_STACK}_strawboss-meteo"
}
