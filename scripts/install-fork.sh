#!/usr/bin/env bash
# Installs the newest fork release (dmarchevsky/pi-web) globally with npm and
# restarts the pi-web systemd user service if it runs. See docs/fork-release.md.
#
#   scripts/install-fork.sh              install if a newer build is out, then restart
#   scripts/install-fork.sh --check      only compare the installed and latest versions
#   scripts/install-fork.sh --force      reinstall even when already up to date
#   scripts/install-fork.sh --no-restart install without touching the service
#   scripts/install-fork.sh --tag v0.21.0+dm.8   a given build instead of the latest
set -euo pipefail

REPO="dmarchevsky/pi-web"
PACKAGE="@agegr/pi-web"
SERVICE="pi-web.service"

check=0 force=0 restart=1 tag=""
while [ $# -gt 0 ]; do
  case "$1" in
    --check) check=1 ;;
    --force) force=1 ;;
    --no-restart) restart=0 ;;
    --tag) tag="${2:?--tag needs a tag}"; shift ;;
    -h|--help) sed -n '2,9p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

die() { echo "error: $*" >&2; exit 1; }
command -v npm >/dev/null || die "npm is not on PATH"
command -v curl >/dev/null || die "curl is not on PATH"

if [ -z "$tag" ]; then
  # The redirect of releases/latest names the newest release's tag; no API token or rate limit.
  url=$(curl -fsSLI -o /dev/null -w '%{url_effective}' "https://github.com/$REPO/releases/latest") \
    || die "could not reach github.com/$REPO"
  tag="${url##*/tag/}"
  tag="${tag//%2B/+}"
  [ "$tag" != "$url" ] || die "no release found at github.com/$REPO/releases"
fi
latest="${tag#v}"

installed=$(npm ls -g --depth=0 --json "$PACKAGE" 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).dependencies?.["@agegr/pi-web"]?.version??"")}catch{}})' || true)

echo "installed: ${installed:-none}"
echo "latest:    $latest"
[ "$check" -eq 1 ] && exit 0

if [ "$installed" = "$latest" ] && [ "$force" -eq 0 ]; then
  echo "Already up to date."
  exit 0
fi
case "$installed" in
  ""|*+dm.*) ;;
  *) echo "Replacing upstream's $PACKAGE $installed with the fork build." ;;
esac

# The tag's own asset, not releases/latest/download: a release published meanwhile can't swap it.
asset="https://github.com/$REPO/releases/download/${tag//+/%2B}/pi-web.tgz"
echo "Installing $asset"
npm install -g "$asset"

now=$(npm ls -g --depth=0 --json "$PACKAGE" 2>/dev/null \
  | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{process.stdout.write(JSON.parse(s).dependencies?.["@agegr/pi-web"]?.version??"")}catch{}})' || true)
[ "$now" = "$latest" ] || die "installed version is '${now:-none}', expected $latest"
echo "Installed $PACKAGE $now"

if [ "$restart" -eq 1 ] && command -v systemctl >/dev/null && systemctl --user is-active --quiet "$SERVICE"; then
  # A restart ends every running agent turn; scheduled runs under way are marked Interrupted.
  echo "Restarting $SERVICE (running agent turns will stop)"
  systemctl --user restart "$SERVICE"
  sleep 2
  systemctl --user is-active --quiet "$SERVICE" || die "$SERVICE did not come back; see: journalctl --user -u $SERVICE -n 50"
  echo "$SERVICE is running $now"
elif [ "$restart" -eq 1 ]; then
  echo "$SERVICE is not running; start pi-web to use the new build."
fi
