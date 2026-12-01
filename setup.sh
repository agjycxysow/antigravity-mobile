#!/usr/bin/env bash
set -euo pipefail

main() {
  local repo=${AGY_MOBILE_REPO:-https://github.com/agjycxysow/antigravity-mobile.git}
  local branch=${AGY_MOBILE_BRANCH:-main}
  local app_dir=${AGY_MOBILE_APP_DIR:-"$HOME/.local/share/antigravity-mobile"}
  local bin_dir=${AGY_MOBILE_BIN_DIR:-"$HOME/.local/bin"}
  local name target entry changes

  command -v git >/dev/null || { echo "Please install Git and re-run setup.sh" >&2; return 1; }
  command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
    { echo "Please install Node.js 22 or newer and re-run setup.sh" >&2; return 1; }
  command -v agy >/dev/null || { echo "Please install and sign in to the official agy CLI, then re-run setup.sh" >&2; return 1; }

  if [[ -d "$app_dir/.git" ]]; then
    if [[ "$(git -C "$app_dir" config --get remote.origin.url)" != "$repo" || "$(git -C "$app_dir" branch --show-current)" != "$branch" ]]; then
      echo "Existing directory remote or branch does not match install settings; check AGY_MOBILE_APP_DIR" >&2
      return 1
    fi
    changes=$(git -C "$app_dir" status --porcelain)
    if [[ -n "$changes" ]]; then
      echo "Local modifications detected; keeping current checkout and skipping update" >&2
    else
      git -C "$app_dir" pull --quiet --ff-only origin "$branch" 2>/dev/null ||
        { echo "Fast-forward update failed; check repository access and local branch history" >&2; return 1; }
    fi
  else
    mkdir -p "$(dirname "$app_dir")"
    git clone --quiet --branch "$branch" -- "$repo" "$app_dir" 2>/dev/null ||
      { echo "Clone failed; check repository, branch, access permissions, and target directory" >&2; return 1; }
  fi
  app_dir=$(cd "$app_dir" && pwd -P)
  entry="$app_dir/bin/cli.mjs"
  chmod +x "$entry" "$app_dir/install.sh" "$app_dir/uninstall.sh" "$app_dir/setup.sh"
  mkdir -p "$bin_dir"
  for name in agy-mobile antigravity-mobile; do
    target="$bin_dir/$name"
    if [[ -L "$target" && "$(readlink "$target")" = "$entry" ]]; then continue; fi
    if [[ -L "$target" || -e "$target" ]]; then
      echo "Command path is already occupied; check $target or set AGY_MOBILE_BIN_DIR" >&2
      return 1
    fi
    ln -s "$entry" "$target"
  done
  case ":${PATH}:" in
    *":$bin_dir:"*) ;;
    *) if [[ "$bin_dir" = "$HOME/.local/bin" ]]; then echo 'export PATH="$HOME/.local/bin:$PATH"'
       else printf 'export PATH=%q:"$PATH"\n' "$bin_dir"; fi ;;
  esac
  if [[ ${AGY_MOBILE_SKIP_UP:-0} != 1 ]]; then exec "$entry" up "$@"; fi
}
main "$@"
