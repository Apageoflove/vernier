#!/bin/bash
# Install the built .deb in a clean Debian container and drive it under Xvfb with a real model.
set -uo pipefail
sed -i 's#deb.debian.org#mirrors.aliyun.com#g' /etc/apt/sources.list.d/debian.sources
apt-get update -qq >/dev/null
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq xvfb xdotool openbox x11-apps dbus-x11 dunst fonts-noto-cjk ${EXTRA_APT:-} /out/trutina-0.1.0-amd64.deb > /w/tmp/linux-apt.log 2>&1 || { echo "apt failed"; tail -20 /w/tmp/linux-apt.log; exit 1; }
echo "installed: $(dpkg -s trutina | grep -E '^(Version|Status)')"
EXE=$(dpkg -L trutina | grep -E '/trutina$' | head -1); echo "exe=$EXE"
mkdir -p /opt/pw && cd /opt/pw && npm init -y >/dev/null && npm i --silent --registry=https://registry.npmmirror.com playwright-core@1 >/dev/null 2>&1 && echo "playwright-core $(node -p "require('playwright-core/package.json').version")"
useradd -m tester
cp /w/tmp/desktop-smoke/desktop-smoke.mjs /home/tester/smoke.mjs; chown tester /home/tester/smoke.mjs
cat > /home/tester/run.sh <<RUN
set -u
export DISPLAY=:99
Xvfb :99 -screen 0 1440x900x24 >/dev/null 2>&1 &
sleep 2
eval \$(dbus-launch --sh-syntax)
openbox >/dev/null 2>&1 &
sleep 1
dunst > /home/tester/dunst.log 2>&1 &
xeyes >/dev/null 2>&1 &
sleep 1
export EXE='$EXE' DATA=/home/tester/.local/share/trutina BASE=/home/tester/smoke MODEL=\${MODEL:-auto/deepseek-v4.1-flash}
export PROBE_NOTIFY=\${PROBE_NOTIFY:-}
export EXTRA_ARGS='--no-sandbox' PW=file:///opt/pw/node_modules/playwright-core/index.mjs
export HARNESS_MAGPIE_URL=http://host.docker.internal:3425 MAGPIE_API_KEY=magpie
node /home/tester/smoke.mjs
code=\$?
mkdir -p /w/tmp/desktop-smoke/linux && cp -r /home/tester/smoke/shots /home/tester/smoke/results.json /w/tmp/desktop-smoke/linux/ 2>/dev/null
cp \$DATA/logs/*.log /home/tester/smoke/app-stdio.log /home/tester/dunst.log /w/tmp/desktop-smoke/linux/ 2>/dev/null
exit \$code
RUN
chown tester /home/tester/run.sh
su tester -c "PROBE_NOTIFY=${PROBE_NOTIFY:-} MODEL=${MODEL:-auto/deepseek-v4.1-flash} bash /home/tester/run.sh"
smoke=$?
apt-get install -y -qq curl >/dev/null 2>&1

# AppImage: copy next to a writable dir and start it headless; data must land in <dir>/data.
mkdir -p /home/tester/apps && cp /out/trutina-0.1.0-x86_64.AppImage /home/tester/apps/ && chown -R tester /home/tester/apps
su tester -c 'export DISPLAY=:98; Xvfb :98 -screen 0 1280x800x24 >/dev/null 2>&1 & sleep 2; cd /home/tester/apps; APPIMAGE_EXTRACT_AND_RUN=1 MAGPIE_API_KEY=magpie HARNESS_MAGPIE_URL=http://host.docker.internal:3425 timeout 60 ./trutina-0.1.0-x86_64.AppImage --no-sandbox >/home/tester/apps/appimage.log 2>&1 & sleep 40; echo "appimage desktop.log:"; cat /home/tester/apps/trutina-data/logs/desktop.log 2>/dev/null | tail -3; curl -s -o /dev/null -w "port17321 http=%{http_code}\n" http://127.0.0.1:17321/ || true'
cp /home/tester/apps/appimage.log /w/tmp/desktop-smoke/linux/ 2>/dev/null
exit $smoke
