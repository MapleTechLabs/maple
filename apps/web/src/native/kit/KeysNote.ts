// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"

/** The dashed sunken note where ingest keys would show, when they cannot be read; chain its children. */
export const KeysNote = <M>(h: Html.H<M>) =>
	h.p.class(
		"rounded-md border border-dashed bg-surface-sunken px-3 py-2 font-prose text-xs text-muted-foreground",
	)
