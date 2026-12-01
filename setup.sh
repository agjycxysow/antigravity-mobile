#!/usr/bin/env bash
set -euo pipefail

main() (
  local default_repo=https://github.com/agjycxysow/antigravity-mobile.git
  local repo=${AGY_MOBILE_REPO:-$default_repo}
  local branch=${AGY_MOBILE_BRANCH:-main}
  local app_dir=${AGY_MOBILE_APP_DIR:-"$HOME/.local/share/antigravity-mobile"}
  local bin_dir=${AGY_MOBILE_BIN_DIR:-"$HOME/.local/bin"}
  local platform arch asset work release staged='' entry='' legacy changes go_version expected actual
  local primary alias name current

  command -v agy >/dev/null || { echo "Install and sign in to the official agy CLI, then rerun setup.sh" >&2; return 1; }
  case "$(uname -s)" in
    Darwin) platform=darwin ;;
    Linux) platform=linux ;;
    *) echo "Supported hosts are macOS and Linux" >&2; return 1 ;;
  esac
  case "$(uname -m)" in
    arm64|aarch64) arch=arm64 ;;
    x86_64|amd64) arch=amd64 ;;
    *) echo "Supported architectures are arm64 and amd64" >&2; return 1 ;;
  esac

  work=$(mktemp -d)
  trap 'rm -rf -- "$work"; if [[ -n "${staged:-}" ]]; then rm -f -- "$staged"; fi' EXIT
  asset=agy-mobile-$platform-$arch
  release=https://github.com/agjycxysow/antigravity-mobile/releases/latest/download
  legacy="$(cd "$(dirname "$app_dir")" 2>/dev/null && pwd -P || dirname "$app_dir")/$(basename "$app_dir")/bin/cli.mjs"

  if [[ ${AGY_MOBILE_FROM_SOURCE:-0} != 1 && $repo == "$default_repo" && $branch == main ]] &&
     command -v curl >/dev/null &&
     curl -fLSs --connect-timeout 10 --max-time 180 -o "$work/$asset" "$release/$asset" &&
     curl -fLSs --connect-timeout 10 --max-time 30 -o "$work/SHA256SUMS.txt" "$release/SHA256SUMS.txt"; then
    expected=$(awk -v name="$asset" '$2 == name || $2 == "*" name {print $1}' "$work/SHA256SUMS.txt")
    [[ $expected =~ ^[0-9A-Fa-f]{64}$ ]] || { echo "Release checksum is missing or malformed" >&2; return 1; }
    if command -v shasum >/dev/null; then
      actual=$(shasum -a 256 "$work/$asset")
    elif command -v sha256sum >/dev/null; then
      actual=$(sha256sum "$work/$asset")
    else
      echo "Install shasum or sha256sum to verify the release" >&2; return 1
    fi
    [[ $(printf '%s' "$expected" | tr 'A-F' 'a-f') == "${actual%% *}" ]] ||
      { echo "Release checksum verification failed" >&2; return 1; }
    entry="$work/$asset"
  else
    command -v git >/dev/null || { echo "Install Git to use source setup" >&2; return 1; }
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
    legacy="$app_dir/bin/cli.mjs"
    go_version=$(go version 2>/dev/null || true)
    if [[ -f "$app_dir/go.mod" && $go_version =~ [[:space:]]go([0-9]+)\.([0-9]+) ]] &&
       ((BASH_REMATCH[1] > 1 || BASH_REMATCH[1] == 1 && BASH_REMATCH[2] >= 24)); then
      entry="$work/$asset"
      (cd "$app_dir" && CGO_ENABLED=0 go build -ldflags="-s -w" -o "$entry" ./cmd/agy-mobile)
    else
      command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
        { echo "Install Go 1.24 or Node.js 22 to use source setup" >&2; return 1; }
      chmod +x "$legacy" "$app_dir/install.sh" "$app_dir/uninstall.sh" "$app_dir/setup.sh"
    fi
  fi

  mkdir -p "$bin_dir"
  bin_dir=$(cd "$bin_dir" && pwd -P)
  primary="$bin_dir/agy-mobile"
  alias="$bin_dir/antigravity-mobile"
  for name in "$primary" "$alias"; do
    if [[ -L "$name" ]]; then
      current=$(readlink "$name")
      if [[ $current == "$legacy" || $name == "$alias" && $current == agy-mobile && -n $entry ]]; then continue; fi
    elif [[ ! -e "$name" || $name == "$primary" && -f "$name" && -n $entry &&
            -L "$alias" && $(readlink "$alias") == agy-mobile ]]; then
      continue
    fi
    echo "Command path is already occupied; check $name or set AGY_MOBILE_BIN_DIR" >&2
    return 1
  done
  if [[ -n $entry ]]; then
    staged=$(mktemp "$bin_dir/.agy-mobile.XXXXXX")
    cp "$entry" "$staged"
    chmod 755 "$staged"
    mv -f "$staged" "$primary"
    staged=''
    if [[ ! -L "$alias" || $(readlink "$alias") != agy-mobile ]]; then
      rm -f "$alias"
      ln -s agy-mobile "$alias"
    fi
    entry=$primary
  else
    entry=$legacy
    for name in "$primary" "$alias"; do
      if [[ ! -L "$name" ]]; then ln -s "$entry" "$name"; fi
    done
  fi
  case ":${PATH}:" in
    *":$bin_dir:"*) ;;
    *) if [[ "$bin_dir" = "$HOME/.local/bin" ]]; then echo 'export PATH="$HOME/.local/bin:$PATH"'
       else printf 'export PATH=%q:"$PATH"\n' "$bin_dir"; fi ;;
  esac
  if [[ ${AGY_MOBILE_SKIP_UP:-0} != 1 ]]; then "$entry" up "$@"; fi
)
main "$@"
