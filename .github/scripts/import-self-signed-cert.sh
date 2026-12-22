#!/usr/bin/env bash
# Imports a self-signed APPLE_CERTIFICATE for codesign. The Tauri bundler only resolves identities
# whose name starts with an Apple prefix ("Developer ID Application:", …), so a self-signed one fails
# with "failed to resolve signing identity". This script puts it in a keychain the bundler can reach
# through APPLE_SIGNING_IDENTITY alone, and prints "self-signed" (or "apple" to leave it to Tauri).
# Env: APPLE_CERTIFICATE (base64 .p12), APPLE_CERTIFICATE_PASSWORD, APPLE_SIGNING_IDENTITY, KEYCHAIN_DIR.
# codesign accepts the untrusted identity (CSSMERR_TP_NOT_TRUSTED); the designated requirement pins the leaf.
# NAKHODA_SIGNING_LOCAL_TEST=1 leaves the user keychain search list alone (local tests only).
set -euo pipefail

: "${APPLE_CERTIFICATE:?}" "${APPLE_CERTIFICATE_PASSWORD:?}" "${KEYCHAIN_DIR:?}"
p12="${KEYCHAIN_DIR}/signing.p12"
keychain="${KEYCHAIN_DIR}/nakhoda-signing.keychain-db"
keychain_password="$(openssl rand -hex 16)"
trap 'rm -f "${p12}"' EXIT

printf '%s' "${APPLE_CERTIFICATE}" | base64 --decode > "${p12}"
security create-keychain -p "${keychain_password}" "${keychain}"
security set-keychain-settings -lut 21600 "${keychain}"
security unlock-keychain -p "${keychain_password}" "${keychain}"
security import "${p12}" -k "${keychain}" -f pkcs12 -P "${APPLE_CERTIFICATE_PASSWORD}" -T /usr/bin/codesign > /dev/null
security set-key-partition-list -S apple-tool:,apple:,codesign: -s -k "${keychain_password}" "${keychain}" > /dev/null

# Only identities (certificate + key) are listed, so a CA certificate bundled in the .p12 cannot decide this.
identities="$(security find-identity -p codesigning "${keychain}")"
if grep -Eq '"(iOS Distribution|iPhone Distribution|Apple Distribution|Developer ID Application|Mac App Distribution|Apple Development|iOS App Development|iPhone Developer|Mac Development):' <<< "${identities}"; then
  # Apple-issued: Tauri imports and resolves it itself, as before.
  security delete-keychain "${keychain}"
  echo apple
  exit 0
fi

# Not ${VAR:?}: under the EXIT trap, bash 3.2 would exit 0 from it.
[ -n "${APPLE_SIGNING_IDENTITY:-}" ] || {
  echo "a self-signed APPLE_CERTIFICATE needs APPLE_SIGNING_IDENTITY (its name or SHA-1)" >&2
  exit 1
}
if ! grep -Fq -- "${APPLE_SIGNING_IDENTITY}" <<< "${identities}"; then
  echo "APPLE_SIGNING_IDENTITY does not match an identity in APPLE_CERTIFICATE:" >&2
  grep -E '^ +[0-9]+\)' <<< "${identities}" | sort -u >&2 || echo "  (no code signing identity)" >&2
  exit 1
fi

if [ "${NAKHODA_SIGNING_LOCAL_TEST:-}" != 1 ]; then
  # The bundler runs codesign without --keychain, so the identity must be on the search list.
  existing=()
  while IFS= read -r line; do existing+=("$(sed -e 's/^ *"//' -e 's/"$//' <<< "${line}")"); done \
    < <(security list-keychains -d user)
  security list-keychains -d user -s "${keychain}" ${existing[@]+"${existing[@]}"}
fi
echo self-signed
