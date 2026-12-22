#!/bin/sh
# Cutroom's deb post-remove step (electron-builder.config.cjs: deb.afterRemove). Runs as root.
# On an upgrade ("upgrade") nothing is removed: the new version's after-install runs next.
case "$1" in
  remove|purge)
    if [ "$(readlink /usr/bin/cutroom 2>/dev/null)" = "/opt/Cutroom/cutroom" ]; then rm -f /usr/bin/cutroom; fi
    if [ -f /etc/apparmor.d/cutroom ]; then
      if command -v apparmor_parser > /dev/null 2>&1 && [ -d /sys/kernel/security/apparmor ]; then apparmor_parser --remove /etc/apparmor.d/cutroom > /dev/null 2>&1 || true; fi
      rm -f /etc/apparmor.d/cutroom
    fi
    if command -v update-mime-database > /dev/null 2>&1; then update-mime-database /usr/share/mime || true; fi
    if command -v update-desktop-database > /dev/null 2>&1; then update-desktop-database /usr/share/applications || true; fi
    ;;
esac
exit 0
