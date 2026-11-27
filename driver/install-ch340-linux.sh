#!/usr/bin/env bash
#
# CH340 (1a86:7523) setup helper for Debian / Ubuntu / Linux Mint.
#
# On Linux the CH340 driver is already part of the kernel (module "ch341"),
# so nothing has to be installed. The usual problems are:
#   1. the user is not in the "dialout" group  -> /dev/ttyUSB0 is not accessible
#   2. brltty (screen reader, preinstalled on Ubuntu) grabs the CH340 device
#   3. ModemManager probes the port at the wrong moment
#
# Usage:
#   ./install-ch340-linux.sh            # only report the current state
#   sudo ./install-ch340-linux.sh --apply   # apply the safe fixes
#
set -u

APPLY=0
for arg in "$@"; do
  [ "$arg" = "--apply" ] && APPLY=1
done

ok()   { printf '  \033[32m✓\033[0m %s\n' "$1"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$1"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$1"; }

echo
echo "  CH340 setup check - ACS-15 JPOS Web Tool"
echo "  ----------------------------------------"
echo

# ---------------------------------------------------------------- device
if command -v lsusb >/dev/null 2>&1; then
  if lsusb | grep -qi '1a86:7523'; then
    ok "USB device 1a86:7523 (CH340) found"
    DEVICE=1
  else
    warn "No CH340 (1a86:7523) on USB right now - connect the scale and rerun"
    DEVICE=0
  fi
else
  warn "lsusb is not installed (apt install usbutils) - skipping USB check"
  DEVICE=0
fi

# ---------------------------------------------------------------- module
if lsmod 2>/dev/null | grep -q '^ch341'; then
  ok "kernel module ch341 is loaded"
elif [ -d /sys/module/ch341 ]; then
  ok "kernel module ch341 is available"
else
  warn "module ch341 is not loaded (usually loads automatically on plug-in):"
  echo "      sudo modprobe ch341"
fi

# ---------------------------------------------------------------- tty
TTYS=$(ls /dev/ttyUSB* 2>/dev/null || true)
if [ -n "$TTYS" ]; then
  ok "serial devices: $TTYS"
else
  warn "no /dev/ttyUSB* device yet (plug the scale in)"
fi

# ---------------------------------------------------------------- group
if id -nG "$USER" 2>/dev/null | tr ' ' '\n' | grep -qx dialout; then
  ok "user $USER is in the dialout group"
  GROUP_OK=1
else
  bad "user $USER is NOT in the dialout group (no access to /dev/ttyUSB*)"
  GROUP_OK=0
fi

# ---------------------------------------------------------------- brltty
if systemctl is-active --quiet brltty-udev 2>/dev/null || systemctl is-active --quiet brltty 2>/dev/null; then
  bad "brltty is running and may steal the CH340 device (known Ubuntu issue)"
  BRLTTY=1
else
  ok "brltty is not running"
  BRLTTY=0
fi

# ---------------------------------------------------------------- modemmanager
if systemctl is-active --quiet ModemManager 2>/dev/null; then
  warn "ModemManager is running - it may briefly probe the port; usually harmless"
fi

echo
if [ "$APPLY" -eq 0 ]; then
  echo "  To apply the fixes automatically:"
  echo "      sudo $0 --apply"
  echo
  echo "  Manual commands:"
  [ "$GROUP_OK" -eq 0 ] && echo "      sudo usermod -aG dialout $USER     # then log out and back in"
  echo "      sudo tee /etc/udev/rules.d/99-ch340.rules >/dev/null <<'EOF'"
  echo '      SUBSYSTEM=="tty", ATTRS{idVendor}=="1a86", ATTRS{idProduct}=="7523", MODE="0666", GROUP="dialout"'
  echo "      EOF"
  echo "      sudo udevadm control --reload-rules && sudo udevadm trigger"
  [ "$BRLTTY" -eq 1 ] && echo "      sudo systemctl mask brltty-udev.service brltty.service"
  echo
  exit 0
fi

if [ "$(id -u)" -ne 0 ]; then
  bad "--apply needs root: sudo $0 --apply"
  exit 1
fi

echo "  Applying fixes..."
cat >/etc/udev/rules.d/99-ch340.rules <<'EOF'
# ACS-15: CH340 USB-serial, allow access without root
SUBSYSTEM=="tty", ATTRS{idVendor}=="1a86", ATTRS{idProduct}=="7523", MODE="0666", GROUP="dialout"
SUBSYSTEM=="usb", ATTRS{idVendor}=="1a86", ATTRS{idProduct}=="7523", MODE="0666"
EOF
ok "wrote /etc/udev/rules.d/99-ch340.rules"

if [ "$GROUP_OK" -eq 0 ] && [ -n "${SUDO_USER:-}" ]; then
  usermod -aG dialout "$SUDO_USER" && ok "added $SUDO_USER to dialout (log out and back in)"
fi

if [ "$BRLTTY" -eq 1 ]; then
  systemctl mask brltty-udev.service brltty.service >/dev/null 2>&1 && ok "masked brltty"
fi

udevadm control --reload-rules 2>/dev/null && udevadm trigger 2>/dev/null && ok "udev rules reloaded"
echo
echo "  Done. Re-plug the scale, then rerun this script to verify."
echo
