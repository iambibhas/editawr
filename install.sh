#!/usr/bin/env bash
#
# EditAWr installer for Linux and macOS.
#
# Builds the app from the latest main branch (or the current checkout when run
# from one) and installs it under ~/.local on Linux or ~/Applications on macOS.
# No prebuilt release artifacts are used.
#
# Usage:
#   ./install.sh                 # build and install from main
#   ./install.sh --prefix DIR    # Linux install prefix (default: ~/.local)
#   ./install.sh --system        # macOS: install to /Applications (uses sudo)
#   ./install.sh --uninstall     # remove the installed app
#
# Environment:
#   PREFIX=...            Linux install prefix (default: ~/.local)

set -euo pipefail

REPO="iambibhas/editawr"
BRANCH="main"
APP_NAME="EditAWr"
PREFIX="${PREFIX:-$HOME/.local}"
SYSTEM=0
UNINSTALL=0
WORK_DIR=""
SCRIPT_DIR=""

# Determine the checkout directory only when this file was run from disk.
# When piped through bash, $0 is just "bash"; never treat the caller's CWD as
# the EditAWr checkout in that case.
case "$0" in
  */*) SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)" ;;
  install.sh) SCRIPT_DIR="$(pwd)" ;;
esac

log() { printf '==> %s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
need() { command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"; }

usage() {
  cat <<EOF
Install $APP_NAME on Linux or macOS.

Usage:
  ./install.sh [options]

Options:
  --prefix DIR      Linux install prefix (default: ~/.local)
  --system          macOS: install to /Applications instead of ~/Applications
  --uninstall       Remove the installed app
  -h, --help        Show this help

Builds from the $BRANCH branch (or the current checkout when run from one) and
installs the app locally. Node.js 22.12+ and npm are required.
EOF
}

cleanup() {
  if [ -n "$WORK_DIR" ] && [ -d "$WORK_DIR" ]; then
    rm -rf "$WORK_DIR"
  fi
}
trap cleanup EXIT

check_node() {
  need curl
  need tar
  need node
  need npm

  if ! node -e '
    const [major, minor] = process.versions.node.split(".").map(Number);
    process.exit(major > 22 || (major === 22 && minor >= 12) ? 0 : 1);
  ' >/dev/null 2>&1; then
    die "Node.js 22.12+ is required. Install it from https://nodejs.org/ or with Homebrew: brew install node@22"
  fi
}

prepare_source() {
  local label
  if [ -n "$SCRIPT_DIR" ] && [ -f "$SCRIPT_DIR/package.json" ] && [ -d "$SCRIPT_DIR/src" ] && [ -f "$SCRIPT_DIR/scripts/vendor.js" ]; then
    src="$SCRIPT_DIR"
    label="local checkout"
    log "Building from the current checkout"
  else
    label="$BRANCH"
    WORK_DIR="$(mktemp -d)"
    log "Downloading $APP_NAME source from the $BRANCH branch"
    curl -fL --retry 3 --retry-delay 1 \
      -o "$WORK_DIR/source.tar.gz" \
      "https://github.com/$REPO/archive/refs/heads/$BRANCH.tar.gz"
    tar -xzf "$WORK_DIR/source.tar.gz" -C "$WORK_DIR"
    src=""
    for candidate in "$WORK_DIR"/editawr-*; do
      if [ -d "$candidate" ]; then
        src="$candidate"
        break
      fi
    done
    [ -n "$src" ] || die "could not find the downloaded source directory"
  fi
  SOURCE_LABEL="$label"
}

build_app() {
  log "Installing build dependencies (this can take a few minutes)"
  (cd "$src" && CSC_IDENTITY_AUTO_DISCOVERY=false npm ci)

  log "Building the app"
  (cd "$src" && CSC_IDENTITY_AUTO_DISCOVERY=false npm run pack)
}

uninstall_linux() {
  local bin_dir="$PREFIX/bin"
  local lib_dir="$PREFIX/lib/editawr"
  local desktop_dir="$PREFIX/share/applications"

  rm -f "$bin_dir/editawr"
  rm -rf "$lib_dir"
  rm -f "$desktop_dir/editawr.desktop"
  log "Removed $APP_NAME from $PREFIX"
}

uninstall_macos() {
  local dest="/Applications"
  if [ "$SYSTEM" -ne 1 ]; then
    dest="$HOME/Applications"
  fi

  if [ -d "$dest/$APP_NAME.app" ]; then
    if [ "$SYSTEM" -eq 1 ]; then
      sudo rm -rf "$dest/$APP_NAME.app"
    else
      rm -rf "$dest/$APP_NAME.app"
    fi
    log "Removed $APP_NAME from $dest"
  else
    log "$APP_NAME is not installed in $dest"
  fi
}

install_linux() {
  if [ "$UNINSTALL" -eq 1 ]; then
    uninstall_linux
    return
  fi

  check_node
  prepare_source
  build_app

  local app_dir
  app_dir="$(find "$src/dist" -type f -name "editawr" -perm -u+x 2>/dev/null | head -n 1 || true)"
  [ -n "$app_dir" ] || die "the packaged app was not found under $src/dist"
  app_dir="$(dirname "$app_dir")"

  local bin_dir="$PREFIX/bin"
  local lib_dir="$PREFIX/lib/editawr"
  local desktop_dir="$PREFIX/share/applications"

  rm -rf "$lib_dir"
  mkdir -p "$bin_dir" "$lib_dir" "$desktop_dir"
  cp -R "$app_dir"/. "$lib_dir"/

  cat > "$bin_dir/editawr" <<EOF
#!/bin/sh
exec "$lib_dir/editawr" "\$@"
EOF
  chmod 0755 "$bin_dir/editawr"

  cat > "$desktop_dir/editawr.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=EditAWr
Comment=RAW-first photo organizer and editor
Exec="$bin_dir/editawr" %F
Terminal=false
Categories=Graphics;Photography;
Icon=applications-graphics
EOF
  chmod 0644 "$desktop_dir/editawr.desktop"
  command -v update-desktop-database >/dev/null 2>&1 \
    && update-desktop-database "$desktop_dir" >/dev/null 2>&1 || true

  log "Installed $APP_NAME ($SOURCE_LABEL) to $bin_dir/editawr"
  case ":$PATH:" in
    *":$bin_dir:"*) ;;
    *) warn "Add $bin_dir to PATH, then run: editawr" ;;
  esac
}

install_macos() {
  if [ "$UNINSTALL" -eq 1 ]; then
    uninstall_macos
    return
  fi

  check_node
  need codesign
  need ditto
  prepare_source
  build_app

  local app_path
  app_path="$(find "$src/dist" -type d -name "$APP_NAME.app" 2>/dev/null | head -n 1 || true)"
  [ -n "$app_path" ] || die "the packaged app was not found under $src/dist"

  # There is no Developer ID here, so sign locally with an ad-hoc signature.
  # This is enough for the same Mac to run the app; it is not a distributed
  # trust signature.
  log "Ad-hoc signing $APP_NAME.app"
  codesign --force --deep --sign - "$app_path"
  xattr -dr com.apple.quarantine "$app_path" 2>/dev/null || true

  local dest="/Applications"
  if [ "$SYSTEM" -ne 1 ]; then
    dest="$HOME/Applications"
  fi
  mkdir -p "$dest"

  if [ -e "$dest/$APP_NAME.app" ]; then
    if [ "$SYSTEM" -eq 1 ]; then
      sudo rm -rf "$dest/$APP_NAME.app"
    else
      rm -rf "$dest/$APP_NAME.app"
    fi
  fi

  if [ "$SYSTEM" -eq 1 ]; then
    sudo ditto "$app_path" "$dest/$APP_NAME.app"
  else
    ditto "$app_path" "$dest/$APP_NAME.app"
  fi
  xattr -dr com.apple.quarantine "$dest/$APP_NAME.app" 2>/dev/null || true

  log "Installed $APP_NAME ($SOURCE_LABEL) to $dest/$APP_NAME.app"
  log "Launch it with: open \"$dest/$APP_NAME.app\""
}

case "${1:-}" in
  -h|--help)
    usage
    exit 0
    ;;
esac

while [ "$#" -gt 0 ]; do
  case "$1" in
    --prefix)
      [ "$#" -ge 2 ] || die "--prefix requires a value"
      PREFIX="$2"
      shift 2
      ;;
    --system)
      SYSTEM=1
      shift
      ;;
    --uninstall)
      UNINSTALL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (use --help)"
      ;;
  esac
done

case "$(uname -s)" in
  Linux)
    install_linux
    ;;
  Darwin)
    install_macos
    ;;
  *)
    die "unsupported operating system: $(uname -s)"
    ;;
esac
