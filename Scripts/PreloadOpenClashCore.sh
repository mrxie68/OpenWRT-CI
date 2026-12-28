#!/bin/bash
set -euo pipefail

# Preload the latest official MetaCubeX/mihomo binary into OpenWrt rootfs overlay
# (/etc/openclash/core/clash_meta) whenever luci-app-openclash is selected, so a clean
# flash can bring up proxy connectivity immediately without needing external downloads.

WRT_DIR="$GITHUB_WORKSPACE/wrt"
ROOTFS_DIR="$WRT_DIR/files"

if [ ! -f "$WRT_DIR/.config" ]; then
  echo "ERROR: $WRT_DIR/.config not found."
  exit 1
fi

if ! grep -q '^CONFIG_PACKAGE_luci-app-openclash=y$' "$WRT_DIR/.config"; then
  echo "luci-app-openclash is not enabled; skipping clash_meta preload."
  exit 0
fi

ARCH=$(grep -m1 -oP '^CONFIG_ARCH="\K[^"]+' "$WRT_DIR/.config" || true)
case "$ARCH" in
  aarch64) ASSET_PREFIX="mihomo-linux-arm64"; EXPECTED_ELF="ARM aarch64" ;;
  x86_64)  ASSET_PREFIX="mihomo-linux-amd64-v1"; EXPECTED_ELF="x86-64" ;;
  *)
    echo "WARN: Unsupported CONFIG_ARCH='${ARCH}' for clash_meta preload; skipping."
    exit 0
    ;;
esac

AUTH_HEADER=()
if [ -n "${GH_TOKEN:-}" ]; then
  AUTH_HEADER=(-H "Authorization: Bearer ${GH_TOKEN}")
fi

echo "=== Fetching latest MetaCubeX/mihomo release metadata (${ASSET_PREFIX}) ==="
REL_JSON=$(curl --retry 3 --retry-delay 5 -fsSL "${AUTH_HEADER[@]}" \
  -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/MetaCubeX/mihomo/releases/latest")

TAG=$(printf '%s' "$REL_JSON" | jq -r '.tag_name // empty')
if [ -z "$TAG" ]; then
  echo "ERROR: Failed to resolve latest MetaCubeX/mihomo release tag."
  exit 1
fi

ASSET_NAME="${ASSET_PREFIX}-${TAG}.gz"
DOWNLOAD_URL=$(printf '%s' "$REL_JSON" | jq -r --arg name "$ASSET_NAME" '.assets[] | select(.name == $name) | .browser_download_url' | head -n1)
if [ -z "$DOWNLOAD_URL" ]; then
  echo "ERROR: Asset ${ASSET_NAME} not found in MetaCubeX/mihomo release ${TAG}."
  exit 1
fi

TMP_DIR="/tmp/openclash-core-preload"
rm -rf "$TMP_DIR"
mkdir -p "$TMP_DIR" "$ROOTFS_DIR/etc/openclash/core"

echo "Downloading ${ASSET_NAME}..."
curl --retry 3 --retry-delay 5 -fsSL -o "$TMP_DIR/clash_meta.gz" "$DOWNLOAD_URL"
gzip -t "$TMP_DIR/clash_meta.gz"
gzip -dc "$TMP_DIR/clash_meta.gz" > "$TMP_DIR/clash_meta"
chmod 0755 "$TMP_DIR/clash_meta"

FILE_INFO=$(file "$TMP_DIR/clash_meta" || true)
echo "Preloaded binary: $FILE_INFO"
if [[ "$FILE_INFO" != *"$EXPECTED_ELF"* ]]; then
  echo "ERROR: Downloaded clash_meta architecture mismatch (expected ${EXPECTED_ELF})."
  exit 1
fi

install -m 0755 "$TMP_DIR/clash_meta" "$ROOTFS_DIR/etc/openclash/core/clash_meta"
rm -rf "$TMP_DIR"
ls -lh "$ROOTFS_DIR/etc/openclash/core/clash_meta"
echo "=== OpenClash clash_meta (${TAG}) preloaded cleanly ==="
