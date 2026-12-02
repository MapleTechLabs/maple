import { Duration, Effect, Schema } from "effect"

// The framework-free part of `./copy-button`: what Effect UI code takes from it.

/**
 * Copy writes the clipboard, holds `copied`/`error` for the timeout,
 * then falls back to `idle`. A newer copy bumps `generation` so an older reset is dropped.
 * TODO(toast): also toast on copy.
 */

export const CopyStatus = Schema.Literals(["idle", "copied", "error"])
export type CopyStatus = typeof CopyStatus.Type

/** How long a finished copy holds its `copied`/`error` status before it reads idle again. */
const COPY_STATUS_HOLD = Duration.millis(2000)

/** `message` once a finished copy's status hold is over: every copy's reset command answers it. */
export const afterCopyStatusHold = <A>(message: A): Effect.Effect<A> =>
	Effect.as(Effect.sleep(COPY_STATUS_HOLD), message)
