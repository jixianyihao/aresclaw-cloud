#!/usr/bin/env bash
# Run from the extracted package after editing site.env and signing in with skopeo.
set -euo pipefail
cd -- "$(dirname "$0")"
if [[ "$#" -gt 1 || ( "$#" == 1 && "$1" != --check ) ]]; then
  printf >&2 'Usage: bash images/import.sh [--check]\n'
  exit 2
fi
sha256sum --check images.sha256
if [[ "$#" == 1 ]]; then exit 0; fi
source ../site.env
REGISTRY=${REGISTRY%/}
if [[ ! "$REGISTRY" =~ ^[a-zA-Z0-9.:-]+(/[a-z0-9][a-z0-9._-]*)+$ || ! "${REGISTRY%%/*}" =~ [.:] ]]; then
  printf >&2 'Set REGISTRY to host[:port]/project in site.env\n'
  exit 2
fi
command -v skopeo >/dev/null || { echo 'Install skopeo on the import machine.' >&2; exit 1; }
while read -r file ref; do
  printf 'Importing %s/%s\n' "$REGISTRY" "$ref"
  skopeo copy "oci-archive:$file" "docker://$REGISTRY/$ref"
done < tags.txt
