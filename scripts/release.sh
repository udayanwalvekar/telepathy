#!/bin/bash
# Publishes a Telepathy release: every installed laptop then moves to it by itself within about a day.
#
#   scripts/release.sh key                       once, ever: makes the release key and writes release-key.pem, which goes
#                                                into the repo (its private half stays in this Mac's Secure Enclave, its
#                                                handle in ~/.config/telepathy-release). On screen: nothing should pop
#                                                up; macOS asks for Touch ID when the key signs, not when it's made
#   scripts/release.sh <x.y.z> --notes "..."     checks, builds, tries, signs and publishes. On screen: one Touch ID
#                                                window, after "Touch ID now" is printed here, that reads: telepathy-release
#                                                is trying to sign Telepathy <x.y.z>, commit <...>, package <...>
#                                                Touch it only if those match what's printed here
#   scripts/release.sh <x.y.z> --notes "..." --new-key
#                                                the same, when release-key.pem was changed on purpose. Without --new-key a
#                                                release stops unless that file is the last release's, byte for byte.
#                                                Every key laptops will trust is printed before Touch ID is asked for
#   scripts/release.sh <x.y.z> --dry-run --test-key <dir> --out <dir>
#                                                all of it but GitHub, from this folder as it is, with a throwaway key
#                                                (an ordinary one, made in <dir> if it isn't there; no Touch ID).
#                                                <out> gets the files the way GitHub serves them.
#                                                TELEPATHY_REAL_ENCLAVE=1 makes and uses a throwaway key in this Mac's
#                                                Secure Enclave instead
#
# The version is raised in a pull request like any other change (package.json, package-lock.json, plugin.json,
# convex/version.ts); this only checks that they agree. Nothing is published until the package has installed and
# started here, and the signature has been checked the way a laptop checks it.
set -euo pipefail
cd "$(dirname "$0")/.."
REPO=udayanwalvekar/telepathy
KEYDIR="$HOME/.config/telepathy-release"
fail() { echo "release: $*" >&2; exit 1; }
step() { node --no-warnings scripts/build-release.mjs "$@"; }
# This repo is on a personal account: its token is handed to each gh command alone, and gh's own account isn't switched.
as_maker() { GH_TOKEN=$(gh auth token --user udayanwalvekar) gh "$@"; }

W=$(mktemp -d "${TMPDIR:-/tmp}/telepathy-release.XXXXXX")
trap 'rm -rf "$W"' EXIT
DRY='' # only --dry-run sets it: never something left in the shell
# Its name is what macOS shows in the Touch ID window.
signer() {
  if [ -n "$DRY" ] && [ "${TELEPATHY_REAL_ENCLAVE:-}" != 1 ]; then step stand-in "$@"; return; fi
  [ -x "$W/telepathy-release" ] || swiftc -O scripts/release-key.swift -o "$W/telepathy-release"
  "$W/telepathy-release" "$@"
}

if [ "${1:-}" = key ]; then
  [ $# -eq 1 ] || fail "usage: scripts/release.sh key"
  [ ! -e release-key.pem ] || fail "release-key.pem is already here; nothing was made"
  if [ ! -e "$KEYDIR/release.key" ]; then signer keygen "$KEYDIR" >/dev/null; echo "Made the release key; its handle is in $KEYDIR."; fi
  cp "$KEYDIR/public.pem" release-key.pem
  echo "Wrote release-key.pem. Commit it: laptops trust only releases signed by this key."
  exit 0
fi

V=${1:-}; [ $# -gt 0 ] && shift
[[ "$V" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail 'usage: scripts/release.sh key | <x.y.z> --notes "what changed" | <x.y.z> --dry-run --test-key <dir> --out <dir>'
NOTES='' TESTKEY='' OUT='' KEYS=''
while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY=1; shift ;;
    --new-key) KEYS=new; shift ;;
    --notes) NOTES=${2:-}; shift $(($# > 1 ? 2 : 1)) ;;
    --test-key) TESTKEY=${2:-}; shift $(($# > 1 ? 2 : 1)) ;;
    --out) OUT=${2:-}; shift $(($# > 1 ? 2 : 1)) ;;
    *) fail "unknown option $1" ;;
  esac
done
COMMIT=$(git rev-parse HEAD)
SRC=$W/src; mkdir "$SRC"

if [ -n "$DRY" ]; then
  [ -n "$TESTKEY" ] && [ -n "$OUT" ] || fail "--dry-run needs --test-key <dir> and --out <dir>"
  KEYDIR=$TESTKEY
  [ -e "$KEYDIR/release.key" ] || signer keygen "$KEYDIR" test >/dev/null
  [ -e "$KEYDIR/test" ] || fail "$KEYDIR holds a real key; a dry run signs only with a throwaway one"
  git ls-files -z -co --exclude-standard | while IFS= read -r -d '' f; do [ ! -e "$f" ] || printf '%s\0' "$f"; done | tar --null -T - -cf - | tar -xf - -C "$SRC"
  cp "$KEYDIR/public.pem" "$SRC/release-key.pem"
  KEYS=${KEYS:-first}
else
  unset TELEPATHY_RELEASES # only GitHub's own releases count here
  [ -z "$TESTKEY$OUT" ] || fail "--test-key and --out go with --dry-run"
  [ -n "$NOTES" ] || fail 'say what changed: --notes "..."'
  [ -e "$KEYDIR/release.key" ] || fail "the release key isn't on this Mac ($KEYDIR)"
  [ ! -e "$KEYDIR/test" ] || fail "$KEYDIR holds a throwaway key, not the release key"
  [ -z "$(git status --porcelain)" ] || fail "commit everything first"
  [ "$(git rev-parse --abbrev-ref HEAD)" = main ] || fail "release from main"
  git fetch -q origin main
  [ "$COMMIT" = "$(git rev-parse origin/main)" ] || fail "main here isn't the same as GitHub's"
  # Any check GitHub ran on this commit must have passed (today the repo runs none; its tests run here, before merging).
  BAD=$(as_maker api "repos/$REPO/commits/$COMMIT/check-runs" --jq '[.check_runs[] | select(.status != "completed" or (.conclusion | IN("success", "neutral", "skipped") | not)) | .name] | join(", ")')
  [ -z "$BAD" ] || fail "GitHub's checks on this commit aren't green: $BAD"
  LATEST=$(as_maker api "repos/$REPO/releases?per_page=100" --jq '[.[] | select(.draft | not) | .tag_name] | join(" ")')
  for t in $LATEST; do step newer "$V" "${t#v}"; done
  [ -n "$LATEST" ] || KEYS=${KEYS:-first}
  # Only what's in the commit, never loose files in this folder.
  git archive "$COMMIT" | tar -xf - -C "$SRC"
fi

step keys "$SRC" "$KEYDIR" $KEYS
echo "Building Telepathy ${V}..."
SHA=$(step build "$SRC" "$W/out" "$V" "$COMMIT")
echo "Trying it: installing the package and starting it in a throwaway folder..."
step try "$W/out/telepathy-$V.tgz" "$V"
[ -n "$DRY" ] || echo "Touch ID now: sign Telepathy $V, commit ${COMMIT:0:7}, package ${SHA:0:12}"
signer sign "$KEYDIR" "$W/out/manifest.json" > "$W/signature"
step sign-off "$SRC" "$W/out" "$W/signature"

if [ -n "$DRY" ]; then
  mkdir -p "$OUT/latest/download" "$OUT/download/v$V"
  cp "$W/out/telepathy-release.json" "$OUT/latest/download/"
  cp "$W/out/telepathy-release.json" "$W/out/telepathy-$V.tgz" "$OUT/download/v$V/"
  step check "$SRC" "$V" "$OUT"
  echo "Dry run of $V is good: signed, checked and taken from $OUT. Nothing was published."
  exit 0
fi

# gh keeps it a draft until both files are up, so no laptop ever sees half a release.
as_maker release create "v$V" "$W/out/telepathy-release.json" "$W/out/telepathy-$V.tgz" \
  --repo "$REPO" --title "Telepathy $V" --notes "$NOTES" --target "$COMMIT" --latest
echo "Published. Taking it back from GitHub the way a laptop does..."
LATE=$(step check "$SRC" "$V") || fail "v$V is published, but a laptop couldn't take it from GitHub (above). Look at it now: https://github.com/$REPO/releases/tag/v$V"
echo "${LATE:-Telepathy $V is live. Laptops move to it within about a day; telepathy update takes it now.}"
