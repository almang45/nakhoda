#!/usr/bin/env bash
# Copies the tree-sitter grammars the project map needs, and the image codec for crew pictures, into src-tauri/map-wasm, which Tauri bundles as a resource
# (the bun-compiled sidecars have no node_modules to read them from). Run after `pnpm install`.
set -euo pipefail
cd "$(dirname "$0")/.."
out=src-tauri/map-wasm
# pnpm links each dependency into packages/map/node_modules, whatever the store layout is.
grammars=packages/map/node_modules/tree-sitter-wasms/out
runtime=packages/map/node_modules/web-tree-sitter
rm -rf "${out}"
mkdir -p "${out}"
cp "${runtime}/tree-sitter.wasm" "${out}/"
for lang in typescript tsx javascript java go python; do
  cp "${grammars}/tree-sitter-${lang}.wasm" "${out}/"
done
# Crew pictures: the daemon's image worker imports these two from disk (packages/daemon/src/crewAvatar.ts).
photon=packages/daemon/node_modules/@silvia-odwyer/photon
cp "${photon}/photon_rs.js" "${photon}/photon_rs_bg.wasm" "${out}/"
cp "${photon}/LICENSE.md" "${out}/photon-LICENSE.md"
ls -l "${out}"
