#!/usr/bin/env bash
set -euo pipefail
root=$(cd "$(dirname "$0")" && pwd -P)
home_dir=${AGY_MOBILE_HOME:-"$HOME/.antigravity-mobile"}
platform=${AGY_MOBILE_PLATFORM:-$(uname -s)}
dry=0
purge=0
while (($#)); do
  case "$1" in
    --dry-run) dry=1 ;;
    --purge) purge=1 ;;
    --platform) platform=${2:?missing platform}; shift ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
case "$platform" in
  Darwin|DARWIN|darwin) kind=launch; definition="$HOME/Library/LaunchAgents/com.antigravity.mobile.plist" ;;
  Linux|LINUX|linux) kind=systemd; definition="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/antigravity-mobile.service" ;;
  *) exit 2 ;;
esac
if ((dry)); then echo "Remove service ${definition}; purge runtime directory: ${purge}"; exit 0; fi
[[ "$(uname -s)" = Darwin && "$kind" = launch || "$(uname -s)" = Linux && "$kind" = systemd ]] || exit 2
if [[ "$kind" = launch ]]; then
  job="gui/$(id -u)/com.antigravity.mobile"
  if launchctl print "$job" >/dev/null 2>&1; then launchctl bootout "$job"; fi
elif [[ -f "$definition" ]]; then
  if systemctl --user show-environment >/dev/null 2>&1; then systemctl --user disable --now antigravity-mobile.service
  else echo "Run uninstall from a session with systemd user access" >&2; exit 1; fi
fi
if [[ -f "$home_dir/server.pid" ]]; then
  pid=$(cat "$home_dir/server.pid")
  if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
    [[ "$(ps -p "$pid" -o args=)" == *" $root/src/server.js" ]] || { echo "PID belongs to another process" >&2; exit 1; }
    kill "$pid"
    for ((i=0;i<50;i++)); do kill -0 "$pid" 2>/dev/null || break; sleep .1; done
    if kill -0 "$pid" 2>/dev/null; then echo "Background process is still running" >&2; exit 1; fi
  fi
  rm -f "$home_dir/server.pid"
fi
rm -f "$definition"
if [[ "$kind" = systemd ]] && systemctl --user show-environment >/dev/null 2>&1; then systemctl --user daemon-reload; fi
if ((purge)) && [[ -d "$home_dir" ]]; then
  node --input-type=module - "$home_dir" <<'NODE'
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
const dir=path.resolve(process.argv[2]);
if (dir===path.parse(dir).root || dir===os.homedir() || fs.lstatSync(dir).isSymbolicLink()) throw new Error('Invalid runtime directory');
const owned=/^(?:sessions-cache\.json|push\.json|server\.pid|listen\.json|secrets\.json|pairing|server\.log|claim-[a-f0-9]{64})$/;
const entries=fs.readdirSync(dir,{withFileTypes:true});
const files=[];
for (const entry of entries) {
  const file=path.join(dir,entry.name);
  if (entry.isFile() && owned.test(entry.name)) files.push(file);
  else if (entry.isDirectory() && entry.name==='btw') {
    for (const side of fs.readdirSync(file,{withFileTypes:true})) {
      if (!side.isFile() || !/^[\w-]+\.json$/.test(side.name)) throw new Error('Directory contains unrelated files');
      files.push(path.join(file,side.name));
    }
  } else throw new Error('Directory contains unrelated files');
}
for (const file of files) fs.unlinkSync(file);
if (entries.some(e=>e.name==='btw')) fs.rmdirSync(path.join(dir,'btw'));
fs.rmdirSync(dir);
NODE
fi
echo "Uninstalled Antigravity Mobile"
