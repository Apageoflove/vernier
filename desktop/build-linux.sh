#!/bin/bash
# Build Linux deb + AppImage inside node:24-bookworm. Sources are copied so the Windows node_modules stay untouched.
set -euo pipefail
export npm_config_registry=https://registry.npmmirror.com
export ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/
export ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/
export npm_config_cache=/cache/npm ELECTRON_CACHE=/cache/electron ELECTRON_BUILDER_CACHE=/cache/eb
rm -rf /build && mkdir -p /build/harness /build/pi-agent/npm-global/node_modules/@earendil-works
cd /src/harness
tar --exclude=./.git --exclude=./desktop/node_modules --exclude=./desktop/dist --exclude=./desktop/.dev-data --exclude=./tests -cf - . | tar -xf - -C /build/harness
cp -a /src/pi-coding-agent /build/pi-agent/npm-global/node_modules/@earendil-works/pi-coding-agent
cd /build/harness/desktop
npm ci --no-audit --no-fund
npx electron-builder --config electron-builder.config.cjs --linux deb AppImage --x64
mkdir -p /out && rm -f /out/*.deb /out/*.AppImage
cp dist/*.deb dist/*.AppImage /out/
ls -la /out
