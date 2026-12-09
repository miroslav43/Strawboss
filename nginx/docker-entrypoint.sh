#!/bin/sh
# nginx startup script.
# If Let's Encrypt certs don't exist yet, generate a temporary self-signed
# cert so nginx can start (required to serve the ACME challenge on port 80).
# Run ./strawboss.sh ssl:init or the site's deploy.sh to replace with a real cert, then reload:
#   docker compose exec nginx nginx -s reload

set -e

# Domains whose vhost lives in THIS repo's nginx/conf.d AND may start before its first real
# certificate (needs a self-signed placeholder so nginx can start). Only nortiauno.com: the
# other vhosts get their certificates from their own deploy.sh / certbot procedure, and
# licenta.scoala-ai.ro has no vhost at all anymore (F60) - a 1-day self-signed placeholder
# created at EVERY start for a dead name pollutes the letsencrypt volume and can get in the way
# of a later certbot issuance for that name (an unmanaged live/<name> directory is already there).
DOMAINS="nortiauno.com"

for DOMAIN in $DOMAINS; do
  CERT_DIR=/etc/letsencrypt/live/$DOMAIN
  if [ ! -f "$CERT_DIR/fullchain.pem" ]; then
    echo "[entrypoint] No cert found — generating self-signed placeholder for $DOMAIN"
    if ! command -v openssl > /dev/null 2>&1; then
      echo "[entrypoint] Installing openssl..."
      apk add --no-cache openssl
    fi
    mkdir -p "$CERT_DIR"
    openssl req -x509 -nodes -newkey rsa:2048 \
      -keyout  "$CERT_DIR/privkey.pem" \
      -out     "$CERT_DIR/fullchain.pem" \
      -days 1 \
      -subj "/CN=$DOMAIN"
    echo "[entrypoint] Self-signed cert created for $DOMAIN. Run deploy.sh to get a real cert."
  fi
done

exec nginx -g "daemon off;"
