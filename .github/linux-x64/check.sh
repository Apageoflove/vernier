#!/usr/bin/env bash
set -euo pipefail
out="$RUNNER_TEMP/packages"
dest=$(mktemp -d "$RUNNER_TEMP/smoke.XXXXXX")
(cd "$out"; sha256sum -c SHA256SUMS)
tar -xzf "$out/VERNIER-Linux-x64.tar.gz" -C "$dest"
test "$(cat "$dest/VERNIER/REVISION")" = "$SOURCE_REV"
unset HARNESS_DATA_ROOT
run() {
  echo "Checking $2"
  timeout -k 3 55 xvfb-run -a node .github/linux-x64/smoke.mjs "$1" "$2"
}
run "$dest/VERNIER/vernier" portable
run "$dest/VERNIER/workbench" browser
run "$out/VERNIER-Linux-x64.AppImage" appimage
deb="$out/VERNIER-Linux-amd64.deb"
test "$(dpkg-deb --field "$deb" Architecture)" = amd64
sudo apt-get install -y --no-install-recommends "$deb"
test "$(stat -c '%u:%a' /opt/vernier-r18/chrome-sandbox)" = '0:4755'
test "$(cat /opt/vernier-r18/REVISION)" = "$SOURCE_REV"
run /usr/bin/vernier-r18 installed
