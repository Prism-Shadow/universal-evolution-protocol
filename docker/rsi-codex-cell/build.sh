#!/usr/bin/env sh
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
VERSION="${1:-$(cat "${SCRIPT_DIR}/VERSION")}"
if [ "$VERSION" = "--local" ]; then
  VERSION=$(codex --version | sed -n 's/^codex-cli //p')
  case "$VERSION" in
    ""|*[!0-9a-zA-Z.-]*) echo "Cannot determine local Codex version" >&2; exit 1 ;;
  esac
fi
IMAGE="${RSI_EVAL_IMAGE:-rsi-codex-cell:${VERSION}}"

docker build --build-arg "CODEX_VERSION=${VERSION}" -t "$IMAGE" "$SCRIPT_DIR"
actual=$(docker run --rm --pull=never --network=none "$IMAGE" /usr/local/bin/codex --version)
[ "$actual" = "codex-cli $VERSION" ] || { echo "Unexpected Codex version" >&2; exit 1; }
echo "built ${IMAGE} ($actual)"
