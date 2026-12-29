#!/bin/sh
# atmn (Autumn CLI) is run through bunx so its ~200 packages stay out of the lockfile.
# autumn.config.ts imports "atmn", so point module resolution at bunx's own install (its .bin is on PATH).
set -e
exec bunx --package atmn@1.1.25 sh -c \
	'NODE_PATH="$(dirname "$(dirname "$(command -v atmn)")")" exec atmn "$@"' atmn "$@"
