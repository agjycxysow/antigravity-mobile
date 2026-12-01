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
    args=$(ps -ww -p "$pid" -o args=)
    command=$(ps -ww -p "$pid" -o comm=)
    case "${command##*/}:$args" in
      node:*" $root/src/server.js"|agy-mobile:*/agy-mobile\ run|agy-mobile:*/agy-mobile\ run\ *) ;;
      *) echo "PID belongs to another process" >&2; exit 1 ;;
    esac
    kill "$pid"
    for ((i=0;i<50;i++)); do kill -0 "$pid" 2>/dev/null || break; sleep .1; done
    if kill -0 "$pid" 2>/dev/null; then echo "Background process is still running" >&2; exit 1; fi
  fi
  rm -f "$home_dir/server.pid"
fi
rm -f "$definition"
if [[ "$kind" = systemd ]] && systemctl --user show-environment >/dev/null 2>&1; then systemctl --user daemon-reload; fi
if ((purge)) && [[ -d "$home_dir" ]]; then
  [[ ! -L "$home_dir" ]] || { echo "Invalid runtime directory" >&2; exit 1; }
  home_dir=$(cd "$home_dir" && pwd -P)
  [[ "$home_dir" != / && "$home_dir" != "$(cd "$HOME" && pwd -P)" ]] ||
    { echo "Invalid runtime directory" >&2; exit 1; }
  shopt -s dotglob nullglob
  files=("$home_dir"/*)
  for file in "${files[@]}"; do
    name=${file##*/}
    if [[ -f "$file" && ! -L "$file" &&
          $name =~ ^(sessions-cache\.json|push\.json|server\.pid|listen\.json|secrets\.json|pairing|server\.log|claim-[a-f0-9]{64})$ ]]; then
      continue
    fi
    if [[ -d "$file" && ! -L "$file" ]]; then
      if [[ $name == tsnet ]]; then continue; fi
      if [[ $name == btw ]]; then
        for side in "$file"/*; do
          [[ -f "$side" && ! -L "$side" && ${side##*/} =~ ^[a-zA-Z0-9_-]+\.json$ ]] ||
            { echo "Directory contains unrelated files" >&2; exit 1; }
        done
        continue
      fi
    fi
    echo "Directory contains unrelated files" >&2; exit 1
  done
  if ((${#files[@]})); then rm -rf -- "${files[@]}"; fi
  rmdir "$home_dir"
fi
echo "Uninstalled Antigravity Mobile"
