#!/usr/bin/env bash
# Install or update forecast-mcp on a Linux server (Debian/Ubuntu or RHEL/Rocky/Alma/CentOS/Fedora), sandboxed, with a daily EIA job.
#   curl -fsSLO https://raw.githubusercontent.com/Nuprostochuvak/forecast-mcp/main/deploy/install.sh
#   less install.sh        # read it first
#   sudo bash install.sh
# What it does: Node.js 22 (official build, checksum-verified) if node >= 18 is missing; system user
# `forecast` (no login, no sudo); code in /opt/forecast-mcp (owned by root, read-only to the service);
# EIA key in /etc/forecast-mcp.env (mode 640, root:forecast; asked for once, never echoed);
# a sandboxed systemd service + daily timer. No ports are opened. Safe to run again to update.
set -euo pipefail
REPO=https://github.com/Nuprostochuvak/forecast-mcp.git
APP=/opt/forecast-mcp
ENVF=/etc/forecast-mcp.env
say() { printf '\n== %s\n' "$*"; }

[ "$(id -u)" -eq 0 ] || { echo "run with sudo"; exit 1; }

say "packages"
if command -v apt-get >/dev/null; then
  need=(); for p in git curl ca-certificates xz-utils tar; do dpkg -s "$p" >/dev/null 2>&1 || need+=("$p"); done
  if [ ${#need[@]} -gt 0 ]; then apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${need[@]}"; fi
elif command -v dnf >/dev/null || command -v yum >/dev/null; then
  PM=$(command -v dnf || command -v yum)
  need=(); for p in git curl ca-certificates xz tar; do rpm -q "$p" >/dev/null 2>&1 || need+=("$p"); done
  if [ ${#need[@]} -gt 0 ]; then "$PM" install -y -q "${need[@]}"; fi
else
  echo "unsupported system: needs apt-get, dnf or yum"; exit 1
fi
NOLOGIN=$(command -v nologin || echo /sbin/nologin)

say "node.js"
NODE=$(command -v node || true)
if [ -z "$NODE" ] || [ "$("$NODE" -p 'process.versions.node.split(".")[0]')" -lt 18 ]; then
  glibc=$(getconf GNU_LIBC_VERSION 2>/dev/null | awk '{print $2}')
  if [ -n "$glibc" ] && [ "$(printf '%s\n2.28\n' "$glibc" | sort -V | head -1)" != 2.28 ]; then
    echo "glibc $glibc is too old for Node.js 22 (needs 2.28+, e.g. RHEL/Rocky/Alma 8+). OS: $(. /etc/os-release; echo "$PRETTY_NAME")"; exit 1
  fi
  case "$(uname -m)" in x86_64) ARCH=x64;; aarch64) ARCH=arm64;; *) echo "unsupported CPU $(uname -m)"; exit 1;; esac
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  base=https://nodejs.org/dist/latest-v22.x
  curl -fsSL "$base/SHASUMS256.txt" -o "$tmp/SHASUMS256.txt"
  tarball=$(grep -oE "node-v22\.[0-9.]+-linux-$ARCH\.tar\.xz" "$tmp/SHASUMS256.txt" | head -1)
  curl -fsSL "$base/$tarball" -o "$tmp/$tarball"
  (cd "$tmp" && grep " $tarball\$" SHASUMS256.txt | sha256sum -c -)
  dir=/opt/${tarball%.tar.xz}
  rm -rf "$dir"; tar -xJf "$tmp/$tarball" -C /opt
  ln -sf "$dir/bin/node" /usr/local/bin/node
  NODE=/usr/local/bin/node
fi
echo "using $NODE $("$NODE" -v)"

say "user"
id forecast >/dev/null 2>&1 || useradd --system --home-dir /var/lib/forecast-mcp --no-create-home --shell "$NOLOGIN" forecast
# the admin who ran sudo may use the MCP server over ssh, so they read the key file via the group
if [ -n "${SUDO_USER:-}" ] && [ "$SUDO_USER" != root ]; then usermod -aG forecast "$SUDO_USER"; fi

say "code"
if [ -d "$APP/.git" ]; then git -C "$APP" fetch -q --depth 1 origin main && git -C "$APP" reset -q --hard origin/main
else git clone -q --depth 1 "$REPO" "$APP"; fi
chown -R root:root "$APP"; chmod -R go-w "$APP"
echo "version $(git -C "$APP" log -1 --format='%h %s')"

say "EIA key"
if ! grep -qE '^EIA_API_KEY=.+' "$ENVF" 2>/dev/null; then
  read -rsp "Paste your EIA API key (input hidden), then Enter: " key < /dev/tty; echo
  [[ "$key" =~ ^[A-Za-z0-9]{20,80}$ ]] || { echo "that does not look like an EIA key"; exit 1; }
  umask 027
  printf 'EIA_API_KEY=%s\nFORECAST_EIA_REGIONS=US48,CAL,TEX,NY,FLA\n' "$key" > "$ENVF"
  unset key
fi
chown root:forecast "$ENVF"; chmod 640 "$ENVF"
echo "key file $ENVF ($(stat -c '%a %U:%G' "$ENVF"))"

say "MCP launcher (for Claude Desktop over ssh)"
cat > /usr/local/bin/forecast-mcp <<EOS
#!/bin/sh
# stdio MCP server; Claude Desktop runs: ssh <user>@<host> forecast-mcp
set -a; . $ENVF; set +a
exec $NODE $APP/bin/forecast-mcp.js
EOS
chmod 755 /usr/local/bin/forecast-mcp

# SELinux (RHEL family): give files placed under /opt their default labels
if command -v restorecon >/dev/null; then restorecon -RF /opt/forecast-mcp /opt/node-v22* "$ENVF" /usr/local/bin/forecast-mcp /usr/local/bin/node 2>/dev/null || true; fi

say "systemd"
sed "s#@NODE@#$NODE#" "$APP/deploy/forecast-eia.service" > /etc/systemd/system/forecast-eia.service
cp "$APP/deploy/forecast-eia.timer" /etc/systemd/system/forecast-eia.timer
systemctl daemon-reload
systemctl enable --now forecast-eia.timer >/dev/null

say "first run"
systemctl start forecast-eia.service || true
journalctl -u forecast-eia.service -n 12 --no-pager -o cat || true
systemctl list-timers forecast-eia.timer --no-pager | head -3
echo
echo "report: /var/lib/forecast-mcp/out/index.html"
echo "done"
