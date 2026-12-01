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
    *) echo "未知参数 $1" >&2; exit 2 ;;
  esac
  shift
done
case "$platform" in
  Darwin|DARWIN|darwin) kind=launch; definition="$HOME/Library/LaunchAgents/com.antigravity.mobile.plist" ;;
  Linux|LINUX|linux) kind=systemd; definition="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user/antigravity-mobile.service" ;;
  *) exit 2 ;;
esac
if ((dry)); then echo "移除服务 ${definition}；清理运行目录选项 ${purge}"; exit 0; fi
[[ "$(uname -s)" = Darwin && "$kind" = launch || "$(uname -s)" = Linux && "$kind" = systemd ]] || exit 2
if [[ "$kind" = launch ]]; then
  job="gui/$(id -u)/com.antigravity.mobile"
  if launchctl print "$job" >/dev/null 2>&1; then launchctl bootout "$job"; fi
elif [[ -f "$definition" ]]; then
  if systemctl --user show-environment >/dev/null 2>&1; then systemctl --user disable --now antigravity-mobile.service
  else echo "请在可访问 systemd 用户服务的会话内卸载" >&2; exit 1; fi
fi
if [[ -f "$home_dir/server.pid" ]]; then
  pid=$(cat "$home_dir/server.pid")
  if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then
    [[ "$(ps -p "$pid" -o args=)" == *" $root/src/server.js" ]] || { echo "PID 已由其他进程使用" >&2; exit 1; }
    kill "$pid"
    for ((i=0;i<50;i++)); do kill -0 "$pid" 2>/dev/null || break; sleep .1; done
    if kill -0 "$pid" 2>/dev/null; then echo "后台进程仍在运行" >&2; exit 1; fi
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
const owned=/^(?:listen\.json|secrets\.json|pairing|server\.log|claim-[a-f0-9]{64})$/;
const entries=fs.readdirSync(dir,{withFileTypes:true});
if(entries.some(e=>!e.isFile()||!owned.test(e.name))) throw new Error('Directory contains unrelated files');
for(const e of entries) fs.unlinkSync(path.join(dir,e.name));
fs.rmdirSync(dir);
NODE
fi
echo "已卸载 Antigravity Mobile"
