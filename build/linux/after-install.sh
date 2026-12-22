#!/bin/sh
# Cutroom's deb post-install step (electron-builder.config.cjs: deb.afterInstall). Runs as root.
# Written without electron-builder's template macros (dollar-brace names) on purpose: it fills them in, and
# this script needs none of them. The app is installed in /opt/Cutroom (productName).
set -e
APP_DIR=/opt/Cutroom

# The command on PATH.
ln -sf "$APP_DIR/cutroom" /usr/bin/cutroom

# Chromium's sandbox: its setuid helper must belong to root with mode 4755. Where the kernel lets
# unprivileged programs make user namespaces, Chromium uses those instead and this is not used.
if [ -f "$APP_DIR/chrome-sandbox" ]; then
  chown root:root "$APP_DIR/chrome-sandbox"
  chmod 4755 "$APP_DIR/chrome-sandbox"
fi

# Ubuntu 23.10 and later (AppArmor 4) refuse user namespaces to unconfined programs. This profile
# lets Cutroom (and only it, by its path) make them, so Chromium's namespace sandbox works. It needs
# AppArmor 4's abi; older systems do not restrict user namespaces and skip it.
PROFILE_SRC="$APP_DIR/resources/apparmor/cutroom"
PROFILE_DST=/etc/apparmor.d/cutroom
if [ -f "$PROFILE_SRC" ] && [ -d /etc/apparmor.d ] && [ -f /etc/apparmor.d/abi/4.0 ]; then
  cp -f "$PROFILE_SRC" "$PROFILE_DST"
  chmod 644 "$PROFILE_DST"
  if command -v apparmor_parser > /dev/null 2>&1 && [ -d /sys/kernel/security/apparmor ]; then
    apparmor_parser --replace --write-cache --skip-read-cache "$PROFILE_DST" || echo "Cutroom: could not load its AppArmor profile; it is loaded at the next start of the computer." >&2
  fi
fi

# File types (.cutroom, .cutroom-template) and the menu entry.
if command -v update-mime-database > /dev/null 2>&1; then update-mime-database /usr/share/mime || true; fi
if command -v update-desktop-database > /dev/null 2>&1; then update-desktop-database /usr/share/applications || true; fi
exit 0
