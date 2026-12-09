#!/usr/bin/env bash
# ============================================================================
# ops.sh — VM operations: monitoring, backup, hardening, cleanup
#
# Thin wrappers around the standalone scripts in scripts/monitor, scripts/backup
# and scripts/ops (those also run from systemd, without strawboss.sh). Runbooks:
# ops/README.md, ops/REBOOT-RUNBOOK.md, ops/SECURITY-NOTES.md.
# ============================================================================

# @section "Ops (VM)"

# @cmd ops:install-timers "Install + start the systemd timers: monitor (1 min + daily 07:00), backup (03:30), restore-test (monthly) [monitor|backup|all]"
cmd_ops__install__timers() {
  header "Install systemd timers"
  local what="${1:-all}" src="$STRAWBOSS_ROOT/ops/systemd" units=()
  case "$what" in
    monitor) units=(strawboss-monitor strawboss-monitor-daily) ;;
    backup)  units=(strawboss-backup strawboss-restore-test) ;;
    all)     units=(strawboss-monitor strawboss-monitor-daily strawboss-backup strawboss-restore-test) ;;
    *) error "Usage: ops:install-timers [monitor|backup|all]"; return 1 ;;
  esac
  local u
  for u in "${units[@]}"; do
    [ -f "$src/$u.service" ] && [ -f "$src/$u.timer" ] || { error "Unit files missing: $src/$u.{service,timer}"; return 1; }
  done
  if [ "$what" != "monitor" ] && ! command -v restic &>/dev/null; then
    warn "restic is not installed — the backup/restore-test timers will fail until: sudo apt-get install -y restic"
  fi
  info "Copying unit files to /etc/systemd/system (needs sudo)..."
  for u in "${units[@]}"; do
    sudo cp "$src/$u.service" "$src/$u.timer" /etc/systemd/system/ || { error "copy failed for $u"; return 1; }
  done
  sudo systemctl daemon-reload
  for u in "${units[@]}"; do
    sudo systemctl enable --now "$u.timer"
  done
  success "Timers enabled: ${units[*]}"
  sudo systemctl list-timers 'strawboss-*' --no-pager 2>/dev/null | head -12 || true
  echo -e "  ${DIM}Next: ./strawboss.sh monitor:test-alert   (needs MONITOR_ALERT_TO + RESEND_* in .env)${NC}"
}

# @cmd ops:uninstall-timers "Stop + remove the monitor/backup/restore-test timers"
cmd_ops__uninstall__timers() {
  header "Uninstall systemd timers"
  local u
  for u in strawboss-monitor strawboss-monitor-daily strawboss-backup strawboss-restore-test; do
    sudo systemctl disable --now "$u.timer" 2>/dev/null || true
    sudo rm -f "/etc/systemd/system/$u.service" "/etc/systemd/system/$u.timer"
  done
  sudo systemctl daemon-reload
  success "Timers removed."
}

# @cmd monitor:run "Run the availability checks once, now [minute|daily] [--dry-run]"
cmd_monitor__run() {
  "$STRAWBOSS_ROOT/scripts/monitor/strawboss-monitor.sh" "${@:-minute}"
}

# @cmd monitor:test-alert "Send a test alert email through Resend (checks MONITOR_ALERT_TO / RESEND_*)"
cmd_monitor__test__alert() {
  "$STRAWBOSS_ROOT/scripts/monitor/strawboss-monitor.sh" --test-alert "$@"
}

# @cmd monitor:status "Show the current state of every monitor check"
cmd_monitor__status() {
  "$STRAWBOSS_ROOT/scripts/monitor/strawboss-monitor.sh" status
}

# @cmd monitor:maintenance "Mute alerts for N minutes (reboot/deploy window) or 'off'"
cmd_monitor__maintenance() {
  "$STRAWBOSS_ROOT/scripts/monitor/strawboss-monitor.sh" --maintenance "${1:-90}"
}

# @cmd backup:run "Run the restic backup now (needs root: sudo ./strawboss.sh backup:run) [--dry-run]"
cmd_backup__run() {
  "$STRAWBOSS_ROOT/scripts/backup/strawboss-backup.sh" "$@"
}

# @cmd backup:restore-test "Restore the latest restic snapshot into /tmp and verify it (needs root)"
cmd_backup__restore__test() {
  "$STRAWBOSS_ROOT/scripts/backup/strawboss-restore-test.sh" "$@"
}

# @cmd ops:harden-perms "chmod 600 .env*, SA file 0400 (dry-run; add --apply)"
cmd_ops__harden__perms() {
  "$STRAWBOSS_ROOT/scripts/ops/harden-perms.sh" "$@"
}

# @cmd ops:docker-cleanup "Remove dead containers + old strawboss images, keep last 3 (dry-run; add --apply)"
cmd_ops__docker__cleanup() {
  "$STRAWBOSS_ROOT/scripts/ops/docker-cleanup.sh" "$@"
}
