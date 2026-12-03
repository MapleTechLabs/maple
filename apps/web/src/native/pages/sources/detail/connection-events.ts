// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What an integration source's Connection tells its page. */
import { UiSchema } from "@effect/ui"
import { Schema } from "effect"

export const ConnectionEvent = UiSchema.TaggedEnum({
	/** A write that changes the source (a toggle, an edit, a check): the page reads it again. */
	Wrote: {},
	/** What the source stands for was removed: the page leaves for `url`, saying so when nothing else did. */
	Gone: { url: Schema.String, toast: Schema.NullOr(Schema.String) },
	/** The removal the page's Delete asked for is open. */
	OpenedRemoval: {},
})
export type ConnectionEvent = typeof ConnectionEvent.Type
