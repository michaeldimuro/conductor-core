#!/usr/bin/env bash
# Conductor one-line installer.
#
#   curl -fsSL https://raw.githubusercontent.com/michaeldimuro/conductor-core/main/scripts/install.sh | bash
#
# Builds Conductor from source and installs it for the current user, with no sudo:
#   app       ~/.local/share/conductor        (CONDUCTOR_INSTALL_DIR)
#   commands  ~/.local/bin/conductor{,d}      (CONDUCTOR_BIN_DIR)
# then runs `conductor install` (LaunchAgent, daemon on http://127.0.0.1:7420).
# Your data in ~/.conductor is never touched. Re-run it to upgrade.
#
# Options (after `bash -s --` when piped, e.g. `... | bash -s -- --no-start`):
#   --ref <branch|tag>   what to install (default: main, or $CONDUCTOR_REF)
#   --no-start           install the commands only; do not run `conductor install`
#   --no-modify-path     do not add the bin directory to your shell profile
#   --yes                answer yes to prompts (e.g. installing Node with Homebrew)
#   --uninstall          stop the daemon, remove the app and commands (keeps ~/.conductor)
#   --help
set -euo pipefail

REPO_URL="${CONDUCTOR_REPO_URL:-https://github.com/michaeldimuro/conductor-core.git}"
REF="${CONDUCTOR_REF:-main}"
INSTALL_DIR="${CONDUCTOR_INSTALL_DIR:-$HOME/.local/share/conductor}"
BIN_DIR="${CONDUCTOR_BIN_DIR:-$HOME/.local/bin}"
NODE_MAJOR_MIN=22
START=1
MODIFY_PATH=1
ASSUME_YES="${CONDUCTOR_YES:-0}"
ACTION=install

# ---------- output ----------
if [ -t 1 ] && [ -z "${NO_COLOR:-}" ]; then
  B=$'\033[1m'; DIM=$'\033[2m'; RED=$'\033[31m'; GRN=$'\033[32m'; YEL=$'\033[33m'; RST=$'\033[0m'
else
  B=''; DIM=''; RED=''; GRN=''; YEL=''; RST=''
fi
step() { printf '%s==>%s %s\n' "$B" "$RST" "$*"; }
ok()   { printf '%s✓%s %s\n' "$GRN" "$RST" "$*"; }
warn() { printf '%s!%s %s\n' "$YEL" "$RST" "$*" >&2; }
die()  { printf '%serror:%s %s\n' "$RED" "$RST" "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Conductor installer: builds Conductor from source and installs it for this user.

  curl -fsSL https://raw.githubusercontent.com/michaeldimuro/conductor-core/main/scripts/install.sh | bash
  curl -fsSL .../install.sh | bash -s -- [options]

Options:
  --ref <branch|tag>   what to install (default: main, or $CONDUCTOR_REF)
  --no-start           install the commands only; do not run `conductor install`
  --no-modify-path     do not add the bin directory to your shell profile
  --yes                answer yes to prompts (e.g. installing Node with Homebrew)
  --uninstall          stop the daemon, remove the app and commands (keeps ~/.conductor)

Environment: CONDUCTOR_INSTALL_DIR (default ~/.local/share/conductor),
             CONDUCTOR_BIN_DIR (default ~/.local/bin), CONDUCTOR_REF, CONDUCTOR_YES=1
EOF
}

# Ask a yes/no question on the terminal, even when this script arrives on stdin.
confirm() {
  [ "$ASSUME_YES" = 1 ] && return 0
  local reply=''
  if [ -r /dev/tty ] && { true </dev/tty; } 2>/dev/null; then
    printf '%s [Y/n] ' "$1" >/dev/tty
    read -r reply </dev/tty || reply=n
  else
    warn "$1 — no terminal to ask on; re-run with --yes to accept."
    return 1
  fi
  case "$reply" in ''|y|Y|yes|YES) return 0 ;; *) return 1 ;; esac
}

# ---------- arguments ----------
while [ $# -gt 0 ]; do
  case "$1" in
    --ref) [ $# -ge 2 ] || die "--ref needs a value"; REF="$2"; shift ;;
    --ref=*) REF="${1#--ref=}" ;;
    --no-start) START=0 ;;
    --no-modify-path) MODIFY_PATH=0 ;;
    --yes|-y) ASSUME_YES=1 ;;
    --uninstall) ACTION=uninstall ;;
    --help|-h) usage; exit 0 ;;
    *) die "unknown option: $1 (see --help)" ;;
  esac
  shift
done

case "$REF" in ''|-*|*[!A-Za-z0-9._/-]*) die "invalid --ref: $REF" ;; esac
case "$INSTALL_DIR" in /*) ;; *) die "CONDUCTOR_INSTALL_DIR must be an absolute path" ;; esac
case "$BIN_DIR" in /*) ;; *) die "CONDUCTOR_BIN_DIR must be an absolute path" ;; esac
case "$INSTALL_DIR$BIN_DIR" in *\'*) die "install paths must not contain a single quote" ;; esac
[ "$INSTALL_DIR" != "$HOME" ] && [ "$INSTALL_DIR" != / ] || die "refusing to use $INSTALL_DIR as the install directory"

# ---------- uninstall ----------
if [ "$ACTION" = uninstall ]; then
  if [ -x "$BIN_DIR/conductor" ]; then
    step "Stopping the daemon and removing the LaunchAgent"
    "$BIN_DIR/conductor" uninstall || warn "conductor uninstall failed; continuing"
  fi
  rm -f "$BIN_DIR/conductor" "$BIN_DIR/conductord"
  [ -f "$INSTALL_DIR/package.json" ] && rm -rf "$INSTALL_DIR"
  ok "Removed $INSTALL_DIR and the commands in $BIN_DIR"
  printf '  Your data is still in %s and logs in %s.\n' "${CONDUCTOR_HOME:-$HOME/.conductor}" "$HOME/Library/Logs/Conductor"
  exit 0
fi

# ---------- preflight ----------
printf '\n%sConductor installer%s %s(%s)%s\n\n' "$B" "$RST" "$DIM" "$REF" "$RST"

[ "$(uname -s)" = Darwin ] || die "Conductor runs as a launchd service and supports macOS only."
ARCH="$(uname -m)"
case "$ARCH" in arm64|x86_64) ;; *) die "unsupported architecture: $ARCH" ;; esac
[ "$(id -u)" -ne 0 ] || die "run this as the user who will own the agents, not as root (no sudo)."

for cmd in curl tar; do command -v "$cmd" >/dev/null 2>&1 || die "$cmd is required"; done
if ! command -v git >/dev/null 2>&1 || ! git --version >/dev/null 2>&1; then
  die "git is required (Conductor versions skills with it). Install it with: xcode-select --install"
fi

node_major() { node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0; }

ensure_node() {
  if command -v node >/dev/null 2>&1 && [ "$(node_major)" -ge "$NODE_MAJOR_MIN" ]; then
    ok "Node.js $(node -v) ($(command -v node))"
    return
  fi
  local have="none"; command -v node >/dev/null 2>&1 && have="$(node -v)"
  warn "Node.js $NODE_MAJOR_MIN or newer is required (found: $have)."
  local brew=''
  for b in "$(command -v brew 2>/dev/null || true)" /opt/homebrew/bin/brew /usr/local/bin/brew; do
    [ -n "$b" ] && [ -x "$b" ] && { brew="$b"; break; }
  done
  if [ -n "$brew" ] && confirm "Install Node.js with Homebrew ($brew install node)?"; then
    "$brew" install node
    eval "$("$brew" shellenv)"
    hash -r
    [ "$(node_major)" -ge "$NODE_MAJOR_MIN" ] || die "Node.js is still older than $NODE_MAJOR_MIN after installing; check \`brew info node\`."
    ok "Node.js $(node -v) ($(command -v node))"
    return
  fi
  die "install Node.js $NODE_MAJOR_MIN+ (https://nodejs.org or \`brew install node\`), then re-run this installer."
}
ensure_node
command -v npm >/dev/null 2>&1 || die "npm is required (it ships with Node.js)"
NODE_BIN="$(command -v node)"

# ---------- build ----------
WORK="$(mktemp -d "${TMPDIR:-/tmp}/conductor-install.XXXXXX")"
STAGE=''
cleanup() {
  rm -rf "$WORK"
  [ -n "$STAGE" ] && rm -rf "$STAGE"
  return 0
}
trap cleanup EXIT

step "Downloading Conductor ($REF)"
git -c advice.detachedHead=false clone --quiet --depth 1 --branch "$REF" "$REPO_URL" "$WORK/src" \
  || die "could not clone $REPO_URL at $REF"

step "Building (this takes a minute or two)"
(
  cd "$WORK/src"
  npm ci --no-audit --no-fund --loglevel=error >"$WORK/npm-ci.log" 2>&1 \
    || { tail -n 40 "$WORK/npm-ci.log" >&2; exit 1; }
  npm run build >"$WORK/build.log" 2>&1 \
    || { tail -n 40 "$WORK/build.log" >&2; exit 1; }
  npm pack --silent --ignore-scripts --pack-destination "$WORK" >"$WORK/pack.name"
) || die "the build failed (output above)"
TARBALL="$WORK/$(tail -n 1 "$WORK/pack.name")"
[ -f "$TARBALL" ] || die "npm pack produced no tarball"
VERSION="$(node -p 'require(process.argv[1]).version' "$WORK/src/package.json")"
COMMIT="$(git -C "$WORK/src" rev-parse --short HEAD)"

step "Installing production dependencies"
mkdir -p "$(dirname "$INSTALL_DIR")"
STAGE="$(mktemp -d "$(dirname "$INSTALL_DIR")/.conductor-stage.XXXXXX")"
tar -xzf "$TARBALL" -C "$STAGE" --strip-components=1
cp "$WORK/src/package-lock.json" "$STAGE/package-lock.json"
(cd "$STAGE" && npm ci --omit=dev --no-audit --no-fund --loglevel=error >"$WORK/npm-prod.log" 2>&1) \
  || { tail -n 40 "$WORK/npm-prod.log" >&2; die "installing dependencies failed"; }
for f in dist/cli/main.js dist/daemon/main.js ui/dist/index.html; do
  [ -f "$STAGE/$f" ] || die "the built package is missing $f"
done
printf '{"version":"%s","ref":"%s","commit":"%s","installedAt":"%s"}\n' \
  "$VERSION" "$REF" "$COMMIT" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" >"$STAGE/install.json"

# Swap the new tree in. The running daemon keeps its open files until restarted below.
if [ -e "$INSTALL_DIR" ]; then
  [ -f "$INSTALL_DIR/package.json" ] || die "$INSTALL_DIR exists and is not a Conductor install; move it or set CONDUCTOR_INSTALL_DIR"
  rm -rf "$INSTALL_DIR.old"
  mv "$INSTALL_DIR" "$INSTALL_DIR.old"
fi
mv "$STAGE" "$INSTALL_DIR"
STAGE=''
rm -rf "$INSTALL_DIR.old"

# ---------- commands ----------
mkdir -p "$BIN_DIR"
for c in conductor conductord; do
  cat >"$BIN_DIR/$c.tmp" <<EOF
#!/bin/sh
# Written by the Conductor installer ($VERSION, $COMMIT). Runs \`$c\` from $INSTALL_DIR.
NODE='$NODE_BIN'
[ -x "\$NODE" ] || NODE="\$(command -v node 2>/dev/null)"
if [ -z "\$NODE" ]; then
  echo "$c: Node.js $NODE_MAJOR_MIN+ is required, but no \\\`node\\\` was found." >&2
  exit 127
fi
exec "\$NODE" '$INSTALL_DIR/bin/$c.mjs' "\$@"
EOF
  chmod 755 "$BIN_DIR/$c.tmp"
  mv "$BIN_DIR/$c.tmp" "$BIN_DIR/$c"
done
"$BIN_DIR/conductor" --version >/dev/null 2>&1 || die "the installed \`conductor\` does not run; see $INSTALL_DIR"
ok "Conductor $VERSION ($COMMIT) installed to $INSTALL_DIR"

# ---------- PATH ----------
on_path() { case ":$PATH:" in *":$1:"*) return 0 ;; *) return 1 ;; esac; }
PATH_NOTE=''
if ! on_path "$BIN_DIR"; then
  if [ "$MODIFY_PATH" = 1 ]; then
    case "$(basename "${SHELL:-/bin/zsh}")" in
      bash) PROFILE="$HOME/.bash_profile" ;;
      fish) PROFILE='' ;;
      *) PROFILE="${ZDOTDIR:-$HOME}/.zshrc" ;;
    esac
    if [ -n "$PROFILE" ]; then
      LINE="export PATH=\"$BIN_DIR:\$PATH\""
      if ! grep -qsF "$LINE" "$PROFILE"; then
        printf '\n# Added by the Conductor installer\n%s\n' "$LINE" >>"$PROFILE"
        ok "Added $BIN_DIR to PATH in $PROFILE"
      fi
      PATH_NOTE="Open a new terminal (or run: source $PROFILE) so \`conductor\` is on your PATH."
    else
      PATH_NOTE="Add $BIN_DIR to your PATH (fish: fish_add_path $BIN_DIR)."
    fi
  else
    PATH_NOTE="$BIN_DIR is not on your PATH; add it to run \`conductor\` by name."
  fi
fi
export PATH="$BIN_DIR:$PATH"

# ---------- start ----------
if [ "$START" = 1 ]; then
  step "Starting the daemon (conductor install)"
  # Also refreshes an existing LaunchAgent so it runs the version just installed.
  conductor install || die "\`conductor install\` failed; run \`conductor doctor\` for details"
else
  printf '\nSkipped starting the daemon (--no-start). Start it with: conductor install\n'
  if [ -f "$HOME/Library/LaunchAgents/ai.conductor.daemon.plist" ]; then
    warn "A Conductor LaunchAgent already exists; run \`conductor install\` so it uses this version."
  fi
fi

printf '\n%sDone.%s\n' "$GRN$B" "$RST"
[ -n "$PATH_NOTE" ] && printf '%s\n' "$PATH_NOTE"
cat <<EOF

Next:
  conductor doctor       check provider logins, Keychain, browser and tunnel
  conductor quickstart   create your first organization (starts real work; add --no-run to only set up)
  conductor open         open the web UI

Upgrade: re-run the install command.
Remove:  curl -fsSL https://raw.githubusercontent.com/michaeldimuro/conductor-core/main/scripts/install.sh | bash -s -- --uninstall
EOF
