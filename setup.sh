#!/usr/bin/env bash
set -euo pipefail

main() {
  local repo=${AGY_MOBILE_REPO:-https://github.com/agjycxysow/antigravity-mobile.git}
  local branch=${AGY_MOBILE_BRANCH:-main}
  local app_dir=${AGY_MOBILE_APP_DIR:-"$HOME/.local/share/antigravity-mobile"}
  local bin_dir=${AGY_MOBILE_BIN_DIR:-"$HOME/.local/bin"}
  local name target entry changes

  command -v git >/dev/null || { echo "请安装 Git 后重新运行 setup.sh" >&2; return 1; }
  command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' ||
    { echo "请安装 Node.js 22 或更高版本后重新运行 setup.sh" >&2; return 1; }
  command -v agy >/dev/null || { echo "请安装官方 agy CLI 并登录，然后重新运行 setup.sh" >&2; return 1; }

  if [[ -d "$app_dir/.git" ]]; then
    if [[ "$(git -C "$app_dir" config --get remote.origin.url)" != "$repo" || "$(git -C "$app_dir" branch --show-current)" != "$branch" ]]; then
      echo "现有目录的仓库或分支与安装参数不同，请检查 AGY_MOBILE_APP_DIR" >&2
      return 1
    fi
    changes=$(git -C "$app_dir" status --porcelain)
    if [[ -n "$changes" ]]; then
      echo "工作区有本地修改，已保留当前版本并跳过更新" >&2
    else
      git -C "$app_dir" pull --quiet --ff-only origin "$branch" 2>/dev/null ||
        { echo "快进更新失败，请检查仓库访问权限与本地分支历史" >&2; return 1; }
    fi
  else
    mkdir -p "$(dirname "$app_dir")"
    git clone --quiet --branch "$branch" -- "$repo" "$app_dir" 2>/dev/null ||
      { echo "克隆失败，请检查仓库、分支、访问权限和目标目录" >&2; return 1; }
  fi
  app_dir=$(cd "$app_dir" && pwd -P)
  entry="$app_dir/bin/cli.mjs"
  chmod +x "$entry" "$app_dir/install.sh" "$app_dir/uninstall.sh" "$app_dir/setup.sh"
  mkdir -p "$bin_dir"
  for name in agy-mobile antigravity-mobile; do
    target="$bin_dir/$name"
    if [[ -L "$target" && "$(readlink "$target")" = "$entry" ]]; then continue; fi
    if [[ -L "$target" || -e "$target" ]]; then
      echo "命令路径已被占用，请检查 $target 或设置 AGY_MOBILE_BIN_DIR" >&2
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
