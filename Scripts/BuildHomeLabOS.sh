#!/bin/bash
set -euo pipefail

# Build HomeLab OS (Go agent + Vite frontend) from pinned upstream commit + local patch
# and stage binaries/assets/init scripts into OpenWrt ./wrt/files/ rootfs overlay.
# Private runtime configs (auth.json, site.json, agent.env, DBs) remain on the router's
# persistent data partition (/mnt/mmcblk0p24/apps/hl-home) and are never baked into firmware.

HOMELAB_REPO="${HOMELAB_OS_REPO:-https://github.com/imetn/homelab-os.git}"
HOMELAB_COMMIT="${HOMELAB_OS_COMMIT:-2f95cbc05ad5b0dcaf631635651ae8439b77689c}"
PATCH_FILE="$GITHUB_WORKSPACE/Patches/homelab-os-openwrt.patch"
WRT_DIR="$GITHUB_WORKSPACE/wrt"
ROOTFS_DIR="$WRT_DIR/files"
BUILD_TMP="/tmp/homelab-os-build"

if [ ! -f "$WRT_DIR/.config" ]; then
  echo "ERROR: $WRT_DIR/.config not found; run Custom Settings first."
  exit 1
fi

ARCH=$(grep -m1 -oP '^CONFIG_ARCH="\K[^"]+' "$WRT_DIR/.config" || true)
case "$ARCH" in
  aarch64) TARGET_GOARCH="arm64" ;;
  x86_64)  TARGET_GOARCH="amd64" ;;
  arm)     TARGET_GOARCH="arm" ;;
  mipsel)  TARGET_GOARCH="mipsle" ;;
  mips)    TARGET_GOARCH="mips" ;;
  *)
    echo "WARN: Unsupported CONFIG_ARCH='${ARCH}' for HomeLab OS; skipping."
    exit 0
    ;;
esac

echo "=== Building HomeLab OS for OpenWrt arch=${ARCH} (GOARCH=${TARGET_GOARCH}) ==="
rm -rf "$BUILD_TMP"
mkdir -p "$BUILD_TMP"

git init -q "$BUILD_TMP/src"
git -C "$BUILD_TMP/src" remote add origin "$HOMELAB_REPO"
if ! git -C "$BUILD_TMP/src" fetch --depth=1 origin "$HOMELAB_COMMIT"; then
  git -C "$BUILD_TMP/src" fetch origin
fi
git -C "$BUILD_TMP/src" checkout -q "$HOMELAB_COMMIT"

if [ -f "$PATCH_FILE" ]; then
  echo "Applying patch: $PATCH_FILE"
  git -C "$BUILD_TMP/src" apply --check --whitespace=nowarn "$PATCH_FILE"
  git -C "$BUILD_TMP/src" apply --whitespace=nowarn "$PATCH_FILE"
fi

echo "--- Building frontend (Vite + React) ---"
cd "$BUILD_TMP/src"
if ! command -v pnpm >/dev/null 2>&1; then
  npm install -g pnpm@10
fi
pnpm install --frozen-lockfile
pnpm build

echo "--- Building Go agent (GOOS=linux GOARCH=${TARGET_GOARCH}) ---"
cd "$BUILD_TMP/src/agent"
export GOTOOLCHAIN=auto
export CGO_ENABLED=0
export GOOS=linux
export GOARCH="$TARGET_GOARCH"
go version
go build -trimpath -ldflags "-s -w" -o "$BUILD_TMP/homelab-agent" .
ls -lh "$BUILD_TMP/homelab-agent"

echo "--- Staging HomeLab OS into $ROOTFS_DIR ---"
mkdir -p \
  "$ROOTFS_DIR/usr/local/bin" \
  "$ROOTFS_DIR/usr/share/homelab-os/dist" \
  "$ROOTFS_DIR/etc/init.d" \
  "$ROOTFS_DIR/etc/homelab-safeops" \
  "$ROOTFS_DIR/etc/uci-defaults"

install -m 0755 "$BUILD_TMP/homelab-agent" "$ROOTFS_DIR/usr/local/bin/homelab-agent"
rm -rf "$ROOTFS_DIR/usr/share/homelab-os/dist"
mkdir -p "$ROOTFS_DIR/usr/share/homelab-os/dist"
cp -a "$BUILD_TMP/src/dist/." "$ROOTFS_DIR/usr/share/homelab-os/dist/"

# Pre-arm device control plane marker (rules stay empty until explicitly configured by user)
: > "$ROOTFS_DIR/etc/homelab-safeops/ctl-armed"

cat <<'EOF' > "$ROOTFS_DIR/etc/init.d/homelab-agent"
#!/bin/sh /etc/rc.common
# OpenWrt procd service for HomeLab OS (firmware binary + persistent external data dir)

START=95
STOP=10
USE_PROCD=1

start_service() {
  [ -w /sys/fs/cgroup/cgroup.subtree_control ] && echo '+memory +cpu +pids' > /sys/fs/cgroup/cgroup.subtree_control 2>/dev/null || true

  [ -f /etc/homelab-agent.conf ] && . /etc/homelab-agent.conf
  DATA_DIR="${HOMELAB_DATA_DIR:-/mnt/mmcblk0p24/apps/hl-home}"

  case "$DATA_DIR" in
    /mnt/mmcblk0p24/*)
      i=0
      while [ "$i" -lt 15 ]; do
        grep -q ' /mnt/mmcblk0p24 ' /proc/mounts && break
        sleep 1
        i=$((i + 1))
      done
      if ! grep -q ' /mnt/mmcblk0p24 ' /proc/mounts; then
        DATA_DIR="/etc/homelab-os"
      fi
      ;;
  esac

  mkdir -p "$DATA_DIR"

  MIHOMO_SECRET=""
  ZTE_AP_URL=""
  ZTE_AP_USER=""
  ZTE_AP_PASS=""
  ZTE_AP_NODE=""
  ZTE_AP_LABEL=""
  HOMELAB_INFRA_PROBES=""
  HOMELAB_DOCKER_SOCK=""
  HOMELAB_STATIC_DIR=""
  HOMELAB_LISTEN=""
  HOMELAB_MIHOMO_URL=""

  if [ -f "$DATA_DIR/agent.env" ]; then
    . "$DATA_DIR/agent.env"
  fi

  STATIC_DIR="${HOMELAB_STATIC_DIR:-/usr/share/homelab-os/dist}"
  DOCKER_SOCK="${HOMELAB_DOCKER_SOCK:-/var/run/docker.sock}"
  LISTEN_ADDR="${HOMELAB_LISTEN:-0.0.0.0:4180}"
  MIHOMO_URL="${HOMELAB_MIHOMO_URL:-http://127.0.0.1:9090}"

  procd_open_instance
  procd_set_param command /usr/local/bin/homelab-agent \
    -listen "$LISTEN_ADDR" \
    -static "$STATIC_DIR" \
    -data "$DATA_DIR" \
    -docker-sock "$DOCKER_SOCK" \
    -mihomo-url "$MIHOMO_URL"
  procd_set_param env \
    "MIHOMO_SECRET=${MIHOMO_SECRET}" \
    "ZTE_AP_URL=${ZTE_AP_URL}" \
    "ZTE_AP_USER=${ZTE_AP_USER}" \
    "ZTE_AP_PASS=${ZTE_AP_PASS}" \
    "ZTE_AP_NODE=${ZTE_AP_NODE}" \
    "ZTE_AP_LABEL=${ZTE_AP_LABEL}" \
    "HOMELAB_INFRA_PROBES=${HOMELAB_INFRA_PROBES}" \
    "HOMELAB_DATA_DIR=${DATA_DIR}" \
    "TZ=CST-8"
  procd_set_param respawn 3600 5 0
  procd_set_param stdout 1
  procd_set_param stderr 1
  procd_close_instance
}
EOF
chmod 0755 "$ROOTFS_DIR/etc/init.d/homelab-agent"

cat <<'EOF' > "$ROOTFS_DIR/etc/uci-defaults/97-homelab-os"
#!/bin/sh
/etc/init.d/homelab-agent enable 2>/dev/null || true

touch /etc/sysupgrade.conf
for entry in /etc/homelab-safeops/ /etc/homelab-agent.conf /etc/openclash/config/; do
  grep -qxF "$entry" /etc/sysupgrade.conf 2>/dev/null || echo "$entry" >> /etc/sysupgrade.conf
done
exit 0
EOF
chmod 0755 "$ROOTFS_DIR/etc/uci-defaults/97-homelab-os"

# LuCI Services -> HomeLab OS control page (start / stop / restart / open web UI)
mkdir -p \
  "$ROOTFS_DIR/usr/share/luci/menu.d" \
  "$ROOTFS_DIR/usr/share/rpcd/acl.d" \
  "$ROOTFS_DIR/www/luci-static/resources/view"

cat <<'EOF' > "$ROOTFS_DIR/usr/share/luci/menu.d/luci-app-homelab-os.json"
{
	"admin/services/homelab-os": {
		"title": "HomeLab OS",
		"order": 90,
		"action": {
			"type": "view",
			"path": "homelab-os"
		},
		"depends": {
			"acl": [ "luci-app-homelab-os" ]
		}
	}
}
EOF

cat <<'EOF' > "$ROOTFS_DIR/usr/share/rpcd/acl.d/luci-app-homelab-os.json"
{
	"luci-app-homelab-os": {
		"description": "Grant access to HomeLab OS service control",
		"read": {
			"ubus": {
				"service": [ "list" ]
			}
		},
		"write": {
			"ubus": {
				"rc": [ "init" ]
			}
		}
	}
}
EOF

cat <<'EOF' > "$ROOTFS_DIR/www/luci-static/resources/view/homelab-os.js"
'use strict';
'require view';
'require rpc';
'require ui';
'require poll';

var callServiceList = rpc.declare({
	object: 'service',
	method: 'list',
	params: [ 'name' ],
	expect: { '': {} }
});

var callRcInit = rpc.declare({
	object: 'rc',
	method: 'init',
	params: [ 'name', 'action' ],
	expect: { '': {} }
});

function parseStatus(res) {
	var svc = res && res['homelab-agent'];
	var inst = svc && svc.instances && svc.instances.instance1;
	var running = !!(inst && inst.running);
	var pid = inst && inst.pid ? inst.pid : null;
	return { running: running, pid: pid };
}

return view.extend({
	load: function() {
		return callServiceList('homelab-agent').catch(function() { return {}; });
	},

	handleAction: function(action, statusEl, btns) {
		btns.forEach(function(b) { b.disabled = true; });
		return callRcInit('homelab-agent', action).then(function() {
			ui.addNotification(null, E('p', {}, _('已发送指令: ') + action), 'info');
			return new Promise(function(resolve) { setTimeout(resolve, 1200); });
		}).then(function() {
			return callServiceList('homelab-agent');
		}).then(function(res) {
			this.updateStatus(statusEl, parseStatus(res));
		}.bind(this)).catch(function(err) {
			ui.addNotification(null, E('p', {}, _('操作失败: ') + err.message), 'error');
		}).finally(function() {
			btns.forEach(function(b) { b.disabled = false; });
		});
	},

	updateStatus: function(el, st) {
		if (!el) return;
		while (el.firstChild) el.removeChild(el.firstChild);
		el.appendChild(E('span', {
			'style': 'display:inline-block;width:8px;height:8px;border-radius:50%;margin-right:8px;background:' +
				(st.running ? '#22c55e' : '#94a3b8')
		}));
		el.appendChild(E('strong', {
			'style': 'color:' + (st.running ? '#16a34a' : '#64748b')
		}, st.running ? _('运行中') : _('已停止')));
		if (st.running && st.pid) {
			el.appendChild(E('span', { 'style': 'margin-left:10px;opacity:0.7;font-size:12px;' }, 'PID: ' + st.pid));
		}
	},

	render: function(initial) {
		var self = this;
		var st = parseStatus(initial);
		var webUrl = window.location.protocol + '//' + window.location.hostname + ':4180';

		var statusEl = E('div', { 'style': 'display:flex;align-items:center;font-size:14px;' });
		this.updateStatus(statusEl, st);

		var btns = [];
		function makeBtn(label, cls, action) {
			var b = E('button', {
				'class': 'cbi-button ' + cls,
				'style': 'margin-right:8px;',
				'click': function() { self.handleAction(action, statusEl, btns); }
			}, label);
			btns.push(b);
			return b;
		}

		var openBtn = E('a', {
			'class': 'cbi-button cbi-button-apply',
			'href': webUrl,
			'target': '_blank',
			'rel': 'noopener noreferrer',
			'style': 'text-decoration:none;'
		}, _('打开 HomeLab OS'));

		poll.add(function() {
			return callServiceList('homelab-agent').then(function(res) {
				self.updateStatus(statusEl, parseStatus(res));
			}).catch(function() {});
		}, 5);

		return E('div', { 'class': 'cbi-map' }, [
			E('h2', {}, _('HomeLab OS')),
			E('div', { 'class': 'cbi-map-descr' }, _('家庭网络监控与管控面板（端口 4180）')),
			E('div', { 'class': 'cbi-section' }, [
				E('div', { 'class': 'cbi-section-node' }, [
					E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, _('运行状态')),
						E('div', { 'class': 'cbi-value-field' }, [ statusEl ])
					]),
					E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, _('Web 控制台')),
						E('div', { 'class': 'cbi-value-field' }, [
							E('a', { 'href': webUrl, 'target': '_blank', 'rel': 'noopener noreferrer' }, webUrl)
						])
					]),
					E('div', { 'class': 'cbi-value' }, [
						E('label', { 'class': 'cbi-value-title' }, _('服务控制')),
						E('div', { 'class': 'cbi-value-field' }, [
							makeBtn(_('启动'), 'cbi-button-action', 'start'),
							makeBtn(_('重启'), 'cbi-button-save', 'restart'),
							makeBtn(_('停止'), 'cbi-button-remove', 'stop'),
							openBtn
						])
					])
				])
			])
		]);
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
EOF

rm -rf "$BUILD_TMP"
echo "=== HomeLab OS staged cleanly into $ROOTFS_DIR ==="
