#!/usr/bin/env bash
# The icon packages accept any nsh-core from 0.7 up, so Cargo gives them the newest one. Once that is newer than the NSH in
# use, the app holds two copies of nsh-core and does not compile (since 0.11.0, 2026-12-23). This ties them to NSH's own.
# Run it before `nsh package`, `nsh test` or `nsh publish` on a machine with an empty or older ~/.nsh.
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(nsh --version | awk '{ print $2 }')
[[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || exit 0   # a nightly brings its own nsh-core
# Only the versions nsh.lock names: a CI cache brings older ones along.
dirs=$(tr -d '\r' < nsh.lock | sed -n 's/^ *"dir": "\(nsh-icon[^"]*\)".*/\1/p')
[ -n "$dirs" ] || { echo "::error::nsh.lock names no icon package"; exit 1; }
# Fast path: when every icon package is already downloaded and pinned to this nsh-core, skip `nsh check`.
pinned=true
for d in $dirs; do
  f="${NSH_HOME:-$HOME/.nsh}/nshms/$d/Cargo.toml"
  [ -f "$f" ] && grep -q "^version = \"=$version\"\$" "$f" || { pinned=false; break; }
done
if $pinned; then
  echo "✓ the icon packages use nsh-core $version"
  exit 0
fi
nsh check > /dev/null 2>&1 || true                     # installs the packages; fails here when the versions are apart
for d in $dirs; do
  f="${NSH_HOME:-$HOME/.nsh}/nshms/$d/Cargo.toml"
  sed -i.bak "s/^version = \">\{0,1\}=[^\"]*\"\$/version = \"=$version\"/" "$f"   # -i.bak: GNU and BSD sed
  rm -f "$f.bak"
  grep -q "^version = \"=$version\"\$" "$f" || { echo "::error::$f names no nsh-core version to pin"; exit 1; }
done
echo "✓ the icon packages use nsh-core $version"
