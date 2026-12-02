import { Duration, Effect, Schema } from "effect"
import { defineMessageUnion } from "@maple/views/data/tagged-union"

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

export const Model = Schema.Struct({ status: CopyStatus, generation: Schema.Finite })
export type Model = typeof Model.Type

export const init = (): Model => ({ status: "idle", generation: 0 })

export const Message = /* @__PURE__ */ defineMessageUnion({
	ClickedCopy: { text: Schema.String },
	SucceededCopy: { generation: Schema.Finite },
	FailedCopy: { generation: Schema.Finite },
	ElapsedCopyStatus: { generation: Schema.Finite },
})
export type Message = typeof Message.Type
