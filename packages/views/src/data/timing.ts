import { Clock, Effect, Schema } from "effect"
import { Command } from "foldkit"
import type { CallableTaggedStruct } from "@maple/views/data/tagged-union"
import { RELOAD_SPIN } from "./timing.helpers"
export { SEARCH_DEBOUNCE, RELOAD_SPIN } from "./timing.helpers"

/** Ends the Reload spin: sends `completed` with the reload `version` after `RELOAD_SPIN`. */
export const reloadSpin = <const Name extends string, const Tag extends string>(
	name: Name,
	completed: CallableTaggedStruct<Tag, { readonly version: Schema.Number }>,
) =>
	Command.define(name, {
		args: { version: Schema.Number },
		messages: [completed],
		execute: ({ version }) => Effect.as(Effect.sleep(RELOAD_SPIN), completed({ version })),
	})

/** Reads the clock: sends `completed` with the current time in epoch ms. */
export const readClock = <const Name extends string, const Tag extends string>(
	name: Name,
	completed: CallableTaggedStruct<Tag, { readonly nowMs: Schema.Number }>,
) =>
	Command.define(name, {
		messages: [completed],
		execute: Effect.map(Clock.currentTimeMillis, (nowMs) => completed({ nowMs })),
	})
