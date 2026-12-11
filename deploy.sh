#!/usr/bin/env bash
# Vision board: first install and every later update.
# Run on the server as root:  bash /opt/vision-board/deploy.sh
# First time (before the folder exists):
#   curl -fsSL https://raw.githubusercontent.com/nzamanova/nzamanova.github.io/main/deploy.sh | bash
#
# What it does:
#   1. Installs git and Docker if they are missing.
#   2. Gets the latest files from GitHub.
#   3. Backs up the user data (keeps the last 14 backups).
#   4. Rebuilds and restarts the site, then checks that it answers.
#
# Settings (optional, as environment variables):
#   DOMAIN        site address, default 173-212-218-177.sslip.io (HTTPS works automatically)
#   ALLOW_SIGNUP  "false" closes new sign-ups, default "true"
#   BRANCH        git branch, default main

set -euo pipefail

main() {
  local repo_url="${REPO_URL:-https://github.com/nzamanova/nzamanova.github.io.git}"
  local branch="${BRANCH:-main}"
  local app_dir="${APP_DIR:-/opt/vision-board}"
  local backup_dir="${BACKUP_DIR:-/opt/vision-board-backups}"
  local domain="${DOMAIN:-}"
  local allow_signup="${ALLOW_SIGNUP:-}"

  if [ "$(id -u)" -ne 0 ]; then
    echo "Run this script as root, for example: sudo bash deploy.sh" >&2
    exit 1
  fi

  # Keep the settings from the last run unless new values are given.
  if [ -f "$app_dir/.env" ]; then
    [ -n "$domain" ] || domain="$(sed -n 's/^DOMAIN=//p' "$app_dir/.env")"
    [ -n "$allow_signup" ] || allow_signup="$(sed -n 's/^ALLOW_SIGNUP=//p' "$app_dir/.env")"
  fi
  domain="${domain:-173-212-218-177.sslip.io}"
  allow_signup="${allow_signup:-true}"

  step "Checking git and Docker"
  if ! command -v git >/dev/null 2>&1 || ! command -v curl >/dev/null 2>&1; then
    apt-get update -y
    apt-get install -y git curl ca-certificates
  fi
  if ! command -v docker >/dev/null 2>&1; then
    curl -fsSL https://get.docker.com | sh
  fi
  if ! docker compose version >/dev/null 2>&1; then
    echo "Docker Compose is missing. Install the docker-compose-plugin package and run again." >&2
    exit 1
  fi

  step "Getting the latest files from GitHub ($branch)"
  if [ -d "$app_dir/.git" ]; then
    git -C "$app_dir" fetch --depth 1 origin "$branch"
    git -C "$app_dir" reset --hard "origin/$branch"
  else
    git clone --depth 1 --branch "$branch" "$repo_url" "$app_dir"
  fi
  cd "$app_dir"
  printf 'DOMAIN=%s\nALLOW_SIGNUP=%s\n' "$domain" "$allow_signup" > .env
  chmod 600 .env
  echo "Version: $(git log -1 --format='%h %s (%cd)' --date=short)"

  check_ports

  step "Backing up user data"
  mkdir -p "$backup_dir"
  if docker volume inspect vision-board_data >/dev/null 2>&1; then
    local file
    file="$backup_dir/data-$(date +%Y%m%d-%H%M%S).tar.gz"
    docker run --rm -v vision-board_data:/data:ro -v "$backup_dir":/backup alpine \
      tar czf "/backup/$(basename "$file")" -C /data .
    chmod 600 "$file"
    echo "Backup: $file"
    find "$backup_dir" -maxdepth 1 -name 'data-*.tar.gz' -printf '%T@ %p\n' | sort -rn | tail -n +15 | cut -d' ' -f2- | xargs -r rm -f
  else
    echo "No data yet (first install)."
  fi

  step "Building and starting the site"
  if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
    ufw allow 80/tcp >/dev/null
    ufw allow 443/tcp >/dev/null
  fi
  docker compose up -d --build --remove-orphans
  docker image prune -f >/dev/null

  step "Checking that the site answers"
  local ok=""
  for _ in $(seq 1 30); do
    if docker compose exec -T app wget -qO- http://127.0.0.1:3000/api/health >/dev/null 2>&1; then
      ok="yes"
      break
    fi
    sleep 2
  done
  if [ -z "$ok" ]; then
    echo "The app did not start. Last log lines:" >&2
    docker compose logs --tail 50 app >&2
    exit 1
  fi

  echo
  echo "Done. The site is at: https://$domain"
  echo "The first HTTPS certificate can take up to a minute after the first install."
  echo "Sign-ups open: $allow_signup"
}

step() {
  printf '\n==> %s\n' "$*"
}

# Stop early if another program (for example nginx or Apache) already uses port 80 or 443.
check_ports() {
  local port users
  for port in 80 443; do
    users="$(ss -ltnpH "sport = :$port" 2>/dev/null || true)"
    if [ -n "$users" ] && ! echo "$users" | grep -q docker; then
      echo "Port $port is already used by another program:" >&2
      echo "$users" >&2
      echo "Stop that program or ask for help before you run this script again." >&2
      exit 1
    fi
  done
}

main "$@"; exit $?
