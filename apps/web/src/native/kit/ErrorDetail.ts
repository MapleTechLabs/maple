// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"

// A provider's raw error under its status line (Effect UI), as the PlanetScale card's webhook and
// metrics error boxes: sunken, monospace, broken anywhere so a long URL wraps.

/** A raw error message in a sunken monospace box, under the line that names it. */
export const ErrorDetail = <M>(h: Html.H<M>, message: string) =>
	h.p
		.class("mt-2 break-all rounded-md bg-surface-sunken p-2 font-mono text-xs text-muted-foreground")
		.children(message)
