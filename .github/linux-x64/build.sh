#!/usr/bin/env bash
set -euo pipefail
test "$(uname -sm)" = 'Linux x86_64'
cd "$GITHUB_WORKSPACE"
out="$RUNNER_TEMP/packages"
work="$(mktemp -d "$RUNNER_TEMP/bundle.XXXXXX")"
app="$work/VERNIER"
mkdir "$out" "$app"
download() {
  curl -fLsS --connect-timeout 9 --speed-time 20 --speed-limit 1024 --max-time 150 --retry 2 "$1" -o "$2"
  printf '%s  %s\n' "$3" "$2" | sha256sum -c -
}
# Check the Linux runtime against the upstream release digest before unpacking it.
download https://github.com/electron/electron/releases/download/v45.5.0/electron-v45.5.0-linux-x64.zip \
  "$work/electron.zip" 36b44cd0c3d355ee74557bea2353e4539f96e1a09733a52a052bd093134a6142
unzip -q "$work/electron.zip" -x resources/default_app.asar -d "$app"
mv "$app/electron" "$app/vernier"
chmod 755 "$app/vernier" "$app/chrome-sandbox"
file "$app/vernier" | grep 'ELF 64-bit.*x86-64'
export HARNESS_PI_AGENT_DIR="$GITHUB_WORKSPACE/../pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent"
node .github/linux-x64/stage.cjs "$app"
python3 .github/linux-x64/notices.py "$app/notices"
test -x "$app/resources/backend/harness/rust/target/release/vernier-engine"
ELECTRON_RUN_AS_NODE=1 "$app/vernier" --conditions=vernier-rust-fast --import "$app/resources/backend/harness/rust/boot.mjs" -e 'console.log("Linux native bootstrap passed")'
printf '%s\n' "$SOURCE_REV" > "$app/REVISION"
ELECTRON_RUN_AS_NODE=1 "$app/vernier" -e 'console.log(process.versions.node,process.platform,process.arch); if(process.platform!=="linux"||process.arch!=="x64")process.exit(1)'
# Provide a browser fallback on managed desktops that cannot run a Chromium sandbox.
cat > "$app/workbench" <<'END'
#!/bin/sh
set -eu
base=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd -P)
export ELECTRON_RUN_AS_NODE=1
export HARNESS_DATA_ROOT="${HARNESS_DATA_ROOT:-$HOME/.local/share/vernier-r18}"
exec "$base/vernier" --conditions=vernier-rust-fast --import "$base/resources/backend/harness/rust/boot.mjs" "$base/resources/backend/harness/src/cli.ts" workbench
END
chmod 755 "$app/workbench"
tar -C "$work" --owner=0 --group=0 -cf - VERNIER | gzip -2 > "$out/VERNIER-Linux-x64.tar.gz"
echo 'Portable archive ready'
cat > "$work/vernier-r18.desktop" <<'END'
[Desktop Entry]
Type=Application
Name=VERNIER
Exec=vernier-r18
Icon=vernier-r18
Terminal=false
Categories=Development;
END
deb="$work/deb"
mkdir -p "$deb/DEBIAN" "$deb/opt" "$deb/usr/bin" "$deb/usr/share/applications" "$deb/usr/share/icons/hicolor/512x512/apps"
cp -a "$app" "$deb/opt/vernier-r18"
# The sandbox helper is root owned only in the installed system package.
chmod 4755 "$deb/opt/vernier-r18/chrome-sandbox"
ln -s /opt/vernier-r18/vernier "$deb/usr/bin/vernier-r18"
cp "$work/vernier-r18.desktop" "$deb/usr/share/applications/"
convert desktop/assets/icon.png -resize 512x512 "$deb/usr/share/icons/hicolor/512x512/apps/vernier-r18.png"
deps=$(node -p 'require("./desktop/electron-builder.config.cjs").deb.depends.join(", ")')
cat > "$deb/DEBIAN/control" <<END
Package: vernier-r18
Version: 0.1.17~r18.1
Section: devel
Priority: optional
Architecture: amd64
Maintainer: VERNIER contributors <vernier@users.noreply.github.com>
Homepage: https://github.com/Apageoflove/vernier
Installed-Size: $(du -sk "$deb/opt" | cut -f1)
Depends: $deps
Recommends: git
Description: VERNIER desktop workbench (Linux R18 preview)
END
dpkg-deb --root-owner-group -Zxz -z3 --build "$deb" "$out/VERNIER-Linux-amd64.deb"
download https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-x86_64 \
  "$work/runtime" 617aa77314d57c8b8e4fae9c3f0b35af7b30d5529cb69e98f64f92510ed98a46
cp "$work/vernier-r18.desktop" "$app/"
cp "$deb/usr/share/icons/hicolor/512x512/apps/vernier-r18.png" "$app/vernier-r18.png"
ln -s vernier-r18.png "$app/.DirIcon"
ln -s vernier "$app/AppRun"
image="$out/VERNIER-Linux-x64.AppImage"
mksquashfs "$app" "$work/root.sqfs" -noappend -all-root -comp gzip -Xcompression-level 4 -no-progress
cat "$work/runtime" "$work/root.sqfs" > "$image"
chmod 755 "$image"
"$image" --appimage-version
cd "$out"
sha256sum VERNIER-* | tee SHA256SUMS
