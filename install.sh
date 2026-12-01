#!/usr/bin/env bash
set -euo pipefail
umask 077
root=$(cd "$(dirname "$0")" && pwd -P)
home_dir=${AGY_MOBILE_HOME:-"$HOME/.antigravity-mobile"}
platform=${AGY_MOBILE_PLATFORM:-$(uname -s)}
port=${PORT:-18421}
host=${HOST:-0.0.0.0}
dry=0
start=1
pair=1
while (($#)); do
  case "$1" in
    --dry-run) dry=1 ;;
    --no-pair) pair=0 ;;
    --no-start) start=0 ;;
    --port) port=${2:?missing port}; shift ;;
    --host) host=${2:?missing host}; shift ;;
    --platform) platform=${2:?missing platform}; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
node_bin=$(command -v node) || { echo "Requires Node.js 22+" >&2; exit 1; }
command -v agy >/dev/null || { echo "Requires a signed-in agy CLI" >&2; exit 1; }
"$node_bin" -e 'if(Number(process.versions.node.split(".")[0])<22) process.exit(1)'
export HOST="$host" PORT="$port" AGY_MOBILE_HOME="$home_dir"
[[ "$home_dir" = /* && "$home_dir" != "/" && "$home_dir" != "$HOME" ]] || { echo "Requires a dedicated absolute runtime directory" >&2; exit 2; }
"$node_bin" -e 'if(!/^\d+$/.test(process.env.PORT)||+process.env.PORT<1||+process.env.PORT>65535||!/^[a-zA-Z0-9.:-]+$/.test(process.env.HOST)) process.exit(2)'
case "$platform" in
  Darwin|DARWIN|darwin) kind=launch; definition="$HOME/Library/LaunchAgents/com.antigravity.mobile.plist" ;;
  Linux|LINUX|linux) kind=systemd; definition="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/antigravity-mobile.service" ;;
  *) echo "Unsupported platform: $platform" >&2; exit 2 ;;
esac
if (( ! dry )); then
  [[ "$(uname -s)" = Darwin && "$kind" = launch || "$(uname -s)" = Linux && "$kind" = systemd ]] || exit 2
fi
generate() {
  "$node_bin" --input-type=module - "$kind" "$root" "$node_bin" <<'NODE'
const [kind,root,node] = process.argv.slice(2);
const env = Object.fromEntries(['PATH','HOME','AGY_MOBILE_HOME','HOST','PORT','AGY_APP_DATA_DIR','AGY_REMOTE_INSTANCE_ID']
  .filter(k=>process.env[k]).map(k=>[k,process.env[k]]));
const entry = root+'/src/server.js';
if ([...Object.values(env),entry,node].some(v=>/[\r\n]/.test(v))) throw new Error('Invalid service path');
if (kind==='launch') {
  const xml = s=>s.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;');
  const str = s=>'<string>'+xml(s)+'</string>';
  console.log('<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>Label</key><string>com.antigravity.mobile</string>'+
    '<key>ProgramArguments</key><array>'+str(node)+str(entry)+'</array><key>WorkingDirectory</key>'+str(root)+
    '<key>StandardOutPath</key>'+str(env.AGY_MOBILE_HOME+'/server.log')+
    '<key>StandardErrorPath</key>'+str(env.AGY_MOBILE_HOME+'/server.log')+
    '<key>EnvironmentVariables</key><dict>'+Object.entries(env).map(([k,v])=>'<key>'+k+'</key>'+str(v)).join('')+
    '</dict><key>RunAtLoad</key><true/><key>KeepAlive</key><true/></dict></plist>');
} else {
  const escape = s=>s.replaceAll('%','%%').replaceAll('\\','\\\\').replaceAll('"','\\"');
  const quote = s=>'"'+escape(s)+'"';
  console.log(['[Unit]','Description=Antigravity Mobile','[Service]','Type=simple',
    'WorkingDirectory='+root.replaceAll('%','%%'),
    'ExecStart=:'+quote(node)+' '+quote(entry), ...Object.entries(env).map(([k,v])=>'Environment='+quote(k+'='+v)),
    'StandardOutput=append:'+env.AGY_MOBILE_HOME.replaceAll('%','%%')+'/server.log',
    'StandardError=inherit','Restart=on-failure','RestartSec=2','[Install]','WantedBy=default.target'].join('\n'));
}
NODE
}
if ((dry)); then generate; exit 0; fi
mkdir -p "$home_dir"
"$node_bin" --input-type=module - "$home_dir" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
const file=path.join(process.argv[2],'listen.json');
fs.writeFileSync(file+'.'+process.pid,JSON.stringify({host:process.env.HOST,port:Number(process.env.PORT)}),{mode:0o600});
fs.renameSync(file+'.'+process.pid,file);
NODE
if [[ "$kind" = systemd ]] && ! systemctl --user show-environment >/dev/null 2>&1; then kind=pid; fi
if [[ "$kind" != pid ]]; then
  mkdir -p "$(dirname "$definition")"
  tmp=$(mktemp "${definition}.XXXXXX")
  trap 'rm -f "$tmp"' EXIT
  generate > "$tmp"
  mv "$tmp" "$definition"
fi
if ((!start)); then echo "Service definition generated"; exit 0; fi
if [[ "$kind" = launch ]]; then
  domain="gui/$(id -u)"
  if launchctl print "$domain/com.antigravity.mobile" >/dev/null 2>&1; then launchctl bootout "$domain/com.antigravity.mobile"; fi
  launchctl bootstrap "$domain" "$definition"
elif [[ "$kind" = systemd ]]; then
  systemctl --user daemon-reload
  systemctl --user enable antigravity-mobile.service
  systemctl --user restart antigravity-mobile.service
else
  pidfile="$home_dir/server.pid"
  if [[ -f "$pidfile" ]]; then
    pid=$(cat "$pidfile")
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
      [[ "$(ps -p "$pid" -o args=)" == *" $root/src/server.js" ]] || { echo "PID belongs to another process" >&2; exit 1; }
      kill "$pid"
      for ((i=0;i<50;i++)); do kill -0 "$pid" 2>/dev/null || break; sleep .1; done
      if kill -0 "$pid" 2>/dev/null; then echo "Previous process is still running" >&2; exit 1; fi
    fi
  fi
  nohup "$node_bin" "$root/src/server.js" </dev/null >>"$home_dir/server.log" 2>&1 &
  echo "$!" >"$pidfile"
fi
"$node_bin" --input-type=module - "$root" <<'NODE'
import {setTimeout as delay} from 'node:timers/promises';
import {pathToFileURL} from 'node:url';
const {probeHealth} = await import(pathToFileURL(process.argv[2]+'/src/cli-helpers.js'));
for(let i=0;i<60;i++){
  if ((await probeHealth({host:process.env.HOST,port:Number(process.env.PORT)}))?.ready) process.exit(0);
  await delay(500);
}
console.error('ACP is not ready; run agy-mobile doctor');
process.exit(1);
NODE
if ((pair)); then "$node_bin" "$root/scripts/pair.mjs"; else echo "Gateway is ready"; fi
