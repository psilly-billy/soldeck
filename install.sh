#!/usr/bin/env bash
# Installs everything Soldeck needs on macOS or Linux, then prepares it to start.
#
#   ./install.sh          asks before installing each missing tool
#   ./install.sh --yes    installs missing tools without asking
#
# What it does:
#   1. Checks for Node.js (24, 26, or 22.13 and later), pnpm 11, Docker, the Google Cloud CLI and OpenTofu.
#      On macOS, missing tools are installed with Homebrew, after you agree.
#      On Linux, it prints the official install page for each missing tool,
#      because the right command depends on your distribution.
#   2. Runs `pnpm install --frozen-lockfile` (the project's own dependencies, exactly the versions in
#      pnpm-lock.yaml; they are not part of the repository).
#   3. Runs `pnpm setup:local` (creates .env and starts the local database).
# It is safe to run again at any time. It never changes anything in Google Cloud.
set -u
cd "$(dirname "$0")" || exit 1

assume_yes=false
for arg in "$@"; do
  case "$arg" in
    -y|--yes) assume_yes=true ;;
    *) echo "Unknown option: $arg"; exit 2 ;;
  esac
done

case "$(uname -s)" in
  Darwin) os=mac ;;
  Linux) os=linux ;;
  *) echo "This script is for macOS and Linux. On Windows, run: powershell -ExecutionPolicy Bypass -File install.ps1"; exit 1 ;;
esac

has() { command -v "$1" >/dev/null 2>&1; }

confirm() {
  $assume_yes && return 0
  printf '%s is missing. Install it now? [y/N] ' "$1"
  read -r answer </dev/tty || return 1
  case "$answer" in y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

skipped=""
skip() { skipped="${skipped:+$skipped, }$1"; }

# install_tool <label> <command> <brew arguments> <manual url>
install_tool() {
  label=$1; command_name=$2; brew_args=$3; url=$4
  if has "$command_name"; then echo "  ok       $label"; return; fi
  if [ "$os" != mac ] || ! has brew; then
    echo "  missing  $label. Install it: $url"
    skip "$label"; return
  fi
  if ! confirm "$label"; then
    echo "  skipped  $label. Install it later: $url"
    skip "$label"; return
  fi
  echo "  installing $label (brew install $brew_args) ..."
  # shellcheck disable=SC2086
  if brew install $brew_args && has "$command_name"; then
    echo "  ok       $label"
  else
    echo "  failed   $label. Install it by hand: $url"
    skip "$label"
  fi
}

node_ok() {
  has node || return 1
  # package.json "engines": ^22.13.0 || ^24.0.0 || ^26.0.0
  node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit((a===22 && b>=13) || a===24 || a===26 ? 0 : 1)'
}

echo
echo "Step 1 of 3: tools"

if node_ok; then
  echo "  ok       Node.js $(node --version)"
elif has node; then
  echo "  wrong    Node.js $(node --version) found. Soldeck needs Node.js 24 (recommended), Node.js 26, or 22.13 or later in the Node 22 line."
  echo "           Install Node.js 24 (https://nodejs.org/en/download, or 'nvm install 24') and run this script again."
  exit 1
else
  if [ "$os" = mac ] && has brew && confirm "Node.js 24"; then
    echo "  installing Node.js 24 (brew install node@24) ..."
    brew install node@24 && brew link --overwrite --force node@24
  fi
  if ! node_ok; then
    echo "  missing  Node.js 24. Install it (https://nodejs.org/en/download, or 'nvm install 24') and run this script again."
    exit 1
  fi
  echo "  ok       Node.js $(node --version)"
fi

pnpm_version=$(node -p 'require("./package.json").packageManager.replace(/^pnpm@/, "")')
if has pnpm; then
  echo "  ok       pnpm $(pnpm --version)"
else
  echo "  installing pnpm $pnpm_version ..."
  if has corepack; then
    corepack enable 2>/dev/null && corepack prepare "pnpm@$pnpm_version" --activate
  fi
  has pnpm || npm install --global "pnpm@$pnpm_version"
  if ! has pnpm; then
    echo "  failed   pnpm. Run 'sudo corepack enable' (or 'npm install --global pnpm@$pnpm_version'), then run this script again."
    exit 1
  fi
  echo "  ok       pnpm $(pnpm --version)"
fi

install_tool "Docker" docker "--cask docker" "https://docs.docker.com/get-docker/"
install_tool "Google Cloud CLI" gcloud "--cask google-cloud-sdk" "https://cloud.google.com/sdk/docs/install"
install_tool "OpenTofu" tofu "opentofu" "https://opentofu.org/docs/intro/install/"

echo
echo "Step 2 of 3: project dependencies (pnpm install --frozen-lockfile)"
if ! pnpm install --frozen-lockfile; then
  echo "pnpm install failed. Fix the error above and run this script again."
  exit 1
fi

echo
echo "Step 3 of 3: local setup (pnpm setup:local)"
pnpm setup:local
setup_exit=$?

echo
[ -n "$skipped" ] && echo "Not installed: $skipped. The checks above say when each one is needed."
if [ "$setup_exit" -ne 0 ]; then
  echo "Setup reported problems. Fix what the checks above list (start Docker if it was just installed), then run this script again."
  exit "$setup_exit"
fi
echo "Done. Start Soldeck with:  pnpm start"
echo "The first start builds Soldeck, which takes one to three minutes. Then it opens Soldeck in your"
echo "browser, where you sign in with Google."
