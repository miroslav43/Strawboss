#!/usr/bin/env bash
# ============================================================================
# _lib.sh — Cross-platform utilities, colors, and shared helpers
#
# Sourced by strawboss.sh before any category script.
# Provides: OS detection, colors, formatters, stat/port/size wrappers,
#           and common project helpers (_ensure_env, _load_env, etc.).
# ============================================================================

# ---------------------------------------------------------------------------
# OS Detection
# ---------------------------------------------------------------------------
case "$(uname -s)" in
  Darwin*) STRAWBOSS_OS="macos" ;;
  *)       STRAWBOSS_OS="linux" ;;
esac

# ---------------------------------------------------------------------------
# Colors & Symbols
# ---------------------------------------------------------------------------
if [ -t 1 ]; then
  RED='\033[0;31m'
  GREEN='\033[0;32m'
  YELLOW='\033[1;33m'
  BLUE='\033[0;34m'
  MAGENTA='\033[0;35m'
  CYAN='\033[0;36m'
  WHITE='\033[1;37m'
  GRAY='\033[0;90m'
  BOLD='\033[1m'
  DIM='\033[2m'
  NC='\033[0m'
else
  RED='' GREEN='' YELLOW='' BLUE='' MAGENTA='' CYAN=''
  WHITE='' GRAY='' BOLD='' DIM='' NC=''
fi

# Symbols (UTF-8 literals — bash `echo -e` does not interpret \uXXXX escapes.)
OK="${GREEN}✓${NC}"
FAIL="${RED}✗${NC}"
WARN="${YELLOW}⚠${NC}"
ARROW="${CYAN}▶${NC}"
DOT="${GRAY}•${NC}"

# ---------------------------------------------------------------------------
# Output helpers
# ---------------------------------------------------------------------------
info()    { echo -e "  ${BLUE}●${NC}  $*"; }
success() { echo -e "  ${GREEN}✓${NC}  $*"; }
warn()    { echo -e "  ${YELLOW}⚠${NC}  $*"; }
error()   { echo -e "  ${RED}✗${NC}  $*" >&2; }

header() {
  echo ""
  echo -e "  ${BOLD}${CYAN}┌── $* ──────────────────────────────────────${NC}"
  echo ""
}

divider() {
  echo -e "  ${GRAY}────────────────────────────────────────────────────────${NC}"
}

section() {
  echo ""
  echo -e "  ${BOLD}${WHITE}$*${NC}"
  echo ""
}

# Status line formatters
_ok()   { printf "  ${OK}  %-28s %s\\n" "$1" "${2:-}"; }
_fail() { printf "  ${FAIL}  %-28s %s\\n" "$1" "${2:-}"; }
_warn() { printf "  ${WARN}  %-28s %s\\n" "$1" "${2:-}"; }
_info() { printf "  ${DOT}  %-28s %s\\n" "$1" "${2:-}"; }

require_cmd() {
  if ! command -v "$1" &>/dev/null; then
    error "$1 is required but not installed."
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# Cross-platform wrappers
# ---------------------------------------------------------------------------

# File modification time (epoch seconds)
_stat_mtime() {
  if [ "$STRAWBOSS_OS" = "macos" ]; then
    stat -f %m "$1" 2>/dev/null || echo "0"
  else
    stat -c %Y "$1" 2>/dev/null || echo "0"
  fi
}

# File size in bytes
_stat_size() {
  if [ "$STRAWBOSS_OS" = "macos" ]; then
    stat -f %z "$1" 2>/dev/null || echo "0"
  else
    stat -c %s "$1" 2>/dev/null || echo "0"
  fi
}

# File permission bits as an octal string, e.g. 600 (Linux: stat -c, macOS: stat -f)
_stat_mode() {
  if [ "$STRAWBOSS_OS" = "macos" ]; then
    stat -f %Lp "$1" 2>/dev/null || echo "?"
  else
    stat -c %a "$1" 2>/dev/null || echo "?"
  fi
}

# File owner as "uid:gid" (numeric — names differ between host and containers)
_stat_owner() {
  if [ "$STRAWBOSS_OS" = "macos" ]; then
    stat -f '%u:%g' "$1" 2>/dev/null || echo "?"
  else
    stat -c '%u:%g' "$1" 2>/dev/null || echo "?"
  fi
}

# SHA-256 of a file (Linux: sha256sum, macOS: shasum -a 256)
_sha256() {
  if command -v sha256sum &>/dev/null; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

# Directory size in bytes
_dir_bytes() {
  if [ ! -d "$1" ]; then
    echo "0"
    return
  fi
  if [ "$STRAWBOSS_OS" = "macos" ]; then
    # macOS du doesn't support -b; use -k and multiply
    local kb
    kb=$(du -sk "$1" 2>/dev/null | cut -f1)
    echo $(( ${kb:-0} * 1024 ))
  else
    du -sb "$1" 2>/dev/null | cut -f1 || echo "0"
  fi
}

# Human-readable byte sizes (uses awk, no bc dependency)
_human_size() {
  local bytes="${1:-0}"
  echo "$bytes" | awk '{
    if      ($1 >= 1073741824) printf "%.1f GB", $1/1073741824
    else if ($1 >= 1048576)    printf "%.0f MB", $1/1048576
    else if ($1 >= 1024)       printf "%.0f KB", $1/1024
    else                       printf "%d B", $1
  }'
}

# Check if a TCP port is listening
_port_open() {
  local port="$1"
  if [ "$STRAWBOSS_OS" = "macos" ]; then
    lsof -iTCP:"$port" -sTCP:LISTEN -P -n &>/dev/null && return 0
  else
    if command -v ss &>/dev/null; then
      ss -tlnp 2>/dev/null | grep -q ":${port} " && return 0
    fi
    # Fallback to lsof on Linux too
    if command -v lsof &>/dev/null; then
      lsof -iTCP:"$port" -sTCP:LISTEN -P -n &>/dev/null && return 0
    fi
  fi
  return 1
}

# Get PID of process on a port
_port_process() {
  local port="$1"
  if command -v lsof &>/dev/null; then
    lsof -iTCP:"$port" -sTCP:LISTEN -P -n -t 2>/dev/null | head -1
  fi
}

# Kill processes on a port
_kill_port() {
  local port="$1"
  local pids
  pids=$(lsof -ti tcp:"$port" 2>/dev/null || true)
  if [ -n "$pids" ]; then
    warn "Port $port in use — killing PID(s): $pids"
    echo "$pids" | xargs kill -9 2>/dev/null || true
    sleep 0.4
  fi
}

# Time-ago string from epoch timestamp
_time_ago() {
  local ts="$1"
  [ "$ts" -le 0 ] 2>/dev/null && return
  local now diff
  now=$(date +%s)
  diff=$(( now - ts ))
  if   (( diff < 60 ));    then echo "${DIM}just now${NC}"
  elif (( diff < 3600 ));  then echo "${DIM}$(( diff / 60 ))m ago${NC}"
  elif (( diff < 86400 )); then echo "${DIM}$(( diff / 3600 ))h ago${NC}"
  else echo "${DIM}$(( diff / 86400 ))d ago${NC}"
  fi
}

# ---------------------------------------------------------------------------
# Project helpers
# ---------------------------------------------------------------------------

_free_dev_ports() {
  _kill_port 3000   # admin-web (Next.js)
  _kill_port 3001   # backend (NestJS)
  _kill_port 19000  # Expo dev server
  _kill_port 19001  # Expo Metro bundler
  _kill_port 8081   # Metro fallback
}

_ensure_env() {
  if [ ! -f "$STRAWBOSS_ROOT/.env" ] && [ -f "$STRAWBOSS_ROOT/.env.example" ]; then
    warn ".env not found — copying from .env.example. Edit it with your Supabase credentials."
    cp "$STRAWBOSS_ROOT/.env.example" "$STRAWBOSS_ROOT/.env"
  fi
}

_load_env() {
  _ensure_env
  if [ ! -f "$STRAWBOSS_ROOT/.env" ]; then
    error "No .env file. Create one from .env.example first."
    exit 1
  fi
  set -a
  # shellcheck disable=SC1091
  source "$STRAWBOSS_ROOT/.env"
  set +a
}

_build_packages() {
  info "Building shared packages..."
  pnpm --filter @strawboss/types build
  pnpm --filter @strawboss/validation build
  pnpm --filter @strawboss/ui-tokens build
  pnpm --filter @strawboss/domain build
  pnpm --filter @strawboss/api build
  success "Shared packages built."
}

# UID/GID of `appuser` in Dockerfile.backend / Dockerfile.admin (Alpine adduser).
readonly DOCKER_APP_UID=100
readonly DOCKER_APP_GID=101

# Host bind mounts ./logs and ./uploads must be writable by the container user.
# Do NOT `chown -R miro:miro` over these dirs — backend will crash with EACCES.
# Optional: grant the dev user read/write via ACL (numeric UID avoids dhcpcd/messagebus names).
_ensure_docker_volume_perms() {
  local log_root="$STRAWBOSS_ROOT/logs"
  local upload_root="$STRAWBOSS_ROOT/uploads"
  local dev_user="${STRAWBOSS_DEV_USER:-miro}"

  mkdir -p \
    "$upload_root/avatars" "$upload_root/receipts" \
    "$log_root/web/all" "$log_root/web/error" "$log_root/web/warn" \
    "$log_root/web/info" "$log_root/web/debug" "$log_root/web/flow" "$log_root/web/http" \
    "$log_root/mobile/all" "$log_root/mobile/error" "$log_root/mobile/warn" \
    "$log_root/mobile/info" "$log_root/mobile/flow" "$log_root/mobile/debug"

  # Only root can chown to the container UID. When `prod` is run by a non-root
  # dev user (e.g. miro) these would fail with "Operation not permitted" and,
  # under `set -e`, abort the whole deploy *before* the containers are recreated
  # (the image builds but the swap never happens). Skip them off-root — the dirs
  # keep their ownership from a prior root run and the ACLs below grant access.
  if [ "$(id -u)" -eq 0 ]; then
    chown -R "${DOCKER_APP_UID}:${DOCKER_APP_GID}" "$log_root" "$upload_root"
    chmod -R u+rwX,g+rwX,o+rX "$log_root" "$upload_root"
  fi

  if command -v setfacl &>/dev/null && id "$dev_user" &>/dev/null; then
    setfacl -R -m "u:${dev_user}:rwx" "$log_root" "$upload_root" 2>/dev/null || true
    setfacl -R -d -m "u:${dev_user}:rwx" "$log_root" "$upload_root" 2>/dev/null || true
    setfacl -R -d -m "u:${DOCKER_APP_UID}:rwx" "$log_root" "$upload_root" 2>/dev/null || true
  fi
}

_ensure_dev_redis() {
  if ! command -v docker &>/dev/null; then
    warn "Docker not found — install Redis on localhost:6379 yourself."
    return
  fi
  if ! docker info &>/dev/null 2>&1; then
    warn "Docker daemon not running — Redis unavailable."
    return
  fi
  info "Starting Redis for BullMQ..."
  docker compose up -d redis 2>/dev/null
  success "Redis: localhost:6379"
}

_validate_prod_env() {
  local missing=()
  for var in SUPABASE_URL SUPABASE_SERVICE_ROLE_KEY DATABASE_URL \
             NEXT_PUBLIC_SUPABASE_URL NEXT_PUBLIC_SUPABASE_ANON_KEY \
             NEXT_PUBLIC_API_URL; do
    [ -z "${!var:-}" ] && missing+=("$var")
  done
  if [ ${#missing[@]} -gt 0 ]; then
    error "Missing required .env variables: ${missing[*]}"
    exit 1
  fi
}

# ---------------------------------------------------------------------------
# Mock / dev API helpers (used by scripts/08-mock.sh)
# ---------------------------------------------------------------------------

# Stable seed UUIDs (kept in sync with supabase/seed.sql)
SEED_ADMIN_ID="a0000000-0000-0000-0000-000000000001"
SEED_LOADER_ID="a0000000-0000-0000-0000-000000000002"
SEED_DRIVER_ID="a0000000-0000-0000-0000-000000000003"
SEED_BALER_ID="a0000000-0000-0000-0000-000000000004"
SEED_TRUCK_ID="c0000000-0000-0000-0000-000000000001"
SEED_TRUCK2_ID="c0000000-0000-0000-0000-000000000002"
SEED_LOADER_MACHINE_ID="c0000000-0000-0000-0000-000000000003"
SEED_BALER_MACHINE_ID="c0000000-0000-0000-0000-000000000004"
SEED_PARCEL_ID="e0000000-0000-0000-0000-000000000001"
SEED_DEPOSIT_ID="d0000000-0000-0000-0000-000000000001"

# Default API base for mock scripts. Override with API_URL=... in shell.
_default_api_url() { echo "${API_URL:-http://localhost:3001}"; }

# Map a friendly name (admin|driver|loader|baler) → seed user UUID.
mock_user_id_for() {
  case "${1:-admin}" in
    admin)  echo "$SEED_ADMIN_ID" ;;
    driver) echo "$SEED_DRIVER_ID" ;;
    loader) echo "$SEED_LOADER_ID" ;;
    baler)  echo "$SEED_BALER_ID" ;;
    *)
      error "Unknown user alias: $1 (use: admin, driver, loader, baler)"
      return 1
      ;;
  esac
}

# Map a friendly name → backend role string for JWT.
mock_role_for() {
  case "${1:-admin}" in
    admin)  echo "admin" ;;
    driver) echo "driver" ;;
    loader) echo "loader_operator" ;;
    baler)  echo "baler_operator" ;;
    *)
      error "Unknown user alias: $1 (use: admin, driver, loader, baler)"
      return 1
      ;;
  esac
}

# First admin user id from DATABASE_URL (production / shared DB), or empty if unavailable.
mock_first_admin_id_from_db() {
  if [ -z "${DATABASE_URL:-}" ]; then
    _load_env
  fi
  if [ -z "${DATABASE_URL:-}" ]; then
    echo ""
    return 0
  fi
  require_cmd psql
  sb_psql "$DATABASE_URL" -t -A -c "\
    SELECT id FROM users
    WHERE role = 'admin' AND deleted_at IS NULL
    LIMIT 1;
  " 2>/dev/null | tr -d '[:space:]'
}

# Short-lived admin JWT for POST /notifications/* admin routes.
# Prefers a real admin row in the DB; falls back to SEED_ADMIN_ID (local seed).
mock_notify_admin_jwt() {
  local admin_id
  admin_id="$(mock_first_admin_id_from_db)"
  if [ -z "$admin_id" ]; then
    admin_id="$SEED_ADMIN_ID"
  fi
  mock_jwt "$admin_id" admin
}

# Mint a short-lived HS256 JWT signed with SUPABASE_JWT_SECRET.
# Usage:  mock_jwt <user_id> <role>
# Output: signed JWT on stdout.
mock_jwt() {
  local user_id="${1:-}"
  local role="${2:-admin}"
  if [ -z "$user_id" ]; then
    error "mock_jwt: user_id required"
    return 1
  fi
  if [ -z "${SUPABASE_JWT_SECRET:-}" ]; then
    _load_env
  fi
  if [ -z "${SUPABASE_JWT_SECRET:-}" ]; then
    error "SUPABASE_JWT_SECRET not set in .env — required for mock JWT minting"
    return 1
  fi
  require_cmd node
  USER_ID="$user_id" ROLE="$role" SECRET="$SUPABASE_JWT_SECRET" node -e '
    const crypto = require("crypto");
    const enc = (obj) =>
      Buffer.from(JSON.stringify(obj))
        .toString("base64")
        .replace(/=/g, "")
        .replace(/\+/g, "-")
        .replace(/\//g, "_");
    const now = Math.floor(Date.now() / 1000);
    const header = enc({ alg: "HS256", typ: "JWT" });
    const payload = enc({
      sub: process.env.USER_ID,
      role: process.env.ROLE,
      app_metadata: { role: process.env.ROLE },
      iat: now,
      exp: now + 3600,
      iss: "strawboss-mock-script",
    });
    const data = `${header}.${payload}`;
    const sig = crypto
      .createHmac("sha256", process.env.SECRET)
      .update(data)
      .digest("base64")
      .replace(/=/g, "")
      .replace(/\+/g, "-")
      .replace(/\//g, "_");
    process.stdout.write(`${data}.${sig}`);
  '
}

# POST JSON to the dev backend. Prints response body to stdout; on a non-2xx
# response, also prints status + body to stderr and returns non-zero.
# Usage:  api_post <path> <token> <json_body>
api_post() {
  local path="${1:-}"
  local token="${2:-}"
  local body="${3:-{\}}"
  if [ -z "$path" ] || [ -z "$token" ]; then
    error "api_post: usage: api_post <path> <token> <json_body>"
    return 1
  fi
  require_cmd curl
  local url
  url="$(_default_api_url)${path}"
  local response
  response=$(curl -sS -X POST \
    -H "Authorization: Bearer $token" \
    -H "Content-Type: application/json" \
    -w $'\n__HTTP_STATUS__:%{http_code}' \
    -d "$body" \
    "$url")
  local status_line="${response##*$'\n'__HTTP_STATUS__:}"
  local response_body="${response%$'\n'__HTTP_STATUS__:*}"
  echo "$response_body"
  if [[ ! "$status_line" =~ ^2[0-9][0-9]$ ]]; then
    error "POST $path → HTTP $status_line"
    return 1
  fi
}

# Resolve ANDROID_HOME from env, .env, or common paths
_mobile_resolve_android_home() {
  if [ -f "$STRAWBOSS_ROOT/.env" ] && [ -z "${ANDROID_HOME:-}" ]; then
    local line
    line=$(grep -E '^[[:space:]]*ANDROID_HOME=' "$STRAWBOSS_ROOT/.env" 2>/dev/null | tail -1 || true)
    if [ -n "$line" ]; then
      export ANDROID_HOME="${line#*=}"
      ANDROID_HOME="${ANDROID_HOME%\"}"
      ANDROID_HOME="${ANDROID_HOME#\"}"
      ANDROID_HOME="${ANDROID_HOME%\'}"
      ANDROID_HOME="${ANDROID_HOME#\'}"
    fi
  fi
  if [ -n "${ANDROID_HOME:-}" ] && [ -d "$ANDROID_HOME/platform-tools" ]; then
    return 0
  fi
  local candidates=(
    "${ANDROID_SDK_ROOT:-}"
    "$HOME/Android/Sdk"
    "$HOME/Library/Android/sdk"
    "/root/Android/Sdk"
    "/opt/android-sdk"
    "/usr/lib/android-sdk"
  )
  local d
  for d in "${candidates[@]}"; do
    [ -z "$d" ] && continue
    if [ -d "$d/platform-tools" ]; then
      export ANDROID_HOME="$d"
      return 0
    fi
  done
  return 1
}

# ---------------------------------------------------------------------------
# psql fără parola în argv (`sb_psql "$DATABASE_URL" ...`) — vezi scripts/_pg-url.sh.
# Folosește `sb_psql` în loc de `sb_psql "$DATABASE_URL"`: parola URL-ului nu apare în
# `ps` / /proc/<pid>/cmdline pentru alte conturi locale.
# ---------------------------------------------------------------------------
# shellcheck source=scripts/_pg-url.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/_pg-url.sh"
