#!/bin/sh
# Runs the gateway as uid 10001. When started already unprivileged (the image's `USER 10001:10001`
# default), execs the gateway directly. When started as root (e.g. an explicit root override to hand
# over an older root-owned WAL bind mount), fixes ownership and drops privileges with `setpriv`.
# `exec` keeps the gateway PID 1 so ECS's SIGTERM reaches it for a graceful drain.
set -eu

uid=10001
dir="${INGEST_QUEUE_DIR:-/var/lib/maple-ingest/wal}"

if [ "$(id -u)" -eq 0 ]; then
	mkdir -p "$dir"
	# Any entry an older or rolled-back root task wrote, not just the directory itself.
	if [ -n "$(find "$dir" ! -uid "$uid" -print -quit)" ]; then
		chown -R "$uid:$uid" "$dir"
	fi
	# No capability can come back: an empty bounding and inheritable set, and no_new_privs so a
	# setuid binary cannot raise privileges either.
	exec setpriv --reuid="$uid" --regid="$uid" --clear-groups --inh-caps=-all --bounding-set=-all \
		--no-new-privs -- /usr/local/bin/maple-ingest "$@"
fi

exec /usr/local/bin/maple-ingest "$@"
