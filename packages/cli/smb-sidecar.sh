#!/bin/sh
# SMB sidecar for the Nearby Transfer CLI Docker image.
#
# Configures and starts smbd to share the /data directory over SMB with
# mandatory authentication (no anonymous guest access and no root force user).

set -eu

SHARE_DIR="${SHARE_DIR:-/data}"
SHARE_NAME="${SHARE_NAME:-nearby}"
SMB_USER="${SMB_USER:-nt}"
SMB_PASS="${SMB_PASS:-}"
SMB_UID="${SMB_UID:-1000}"

if [ -z "$SMB_PASS" ] || [ "$SMB_PASS" = "nearby" ] || [ ${#SMB_PASS} -lt 8 ]; then
  echo "[smb-sidecar] ERROR: SMB_PASS must be set to a strong password (at least 8 chars, not the legacy default)." >&2
  exit 1
fi

mkdir -p "$SHARE_DIR"

if ! id "$SMB_USER" >/dev/null 2>&1; then
  adduser -D -H -u "$SMB_UID" "$SMB_USER" 2>/dev/null || adduser -D -H "$SMB_USER"
fi
chown "$SMB_USER" "$SHARE_DIR" 2>/dev/null || true

printf '%s\n%s\n' "$SMB_PASS" "$SMB_PASS" | smbpasswd -a -s "$SMB_USER" >/dev/null

SMB_CONF="/tmp/smb-sidecar.conf"
cat > "$SMB_CONF" <<EOF
[global]
  workgroup = WORKGROUP
  server role = standalone
  security = user
  map to guest = Never
  log level = 1
  bind interfaces only = no

[$SHARE_NAME]
  path = $SHARE_DIR
  browseable = yes
  writable = yes
  guest ok = no
  valid users = $SMB_USER
  create mask = 0640
  directory mask = 0750
EOF

echo "[smb-sidecar] sharing $SHARE_DIR as authenticated smb://<container-ip>/$SHARE_NAME (user: $SMB_USER)"
echo "[smb-sidecar] Windows mount: \\\\<container-ip>\\$SHARE_NAME"
exec smbd -F -S -s "$SMB_CONF"
