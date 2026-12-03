// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Badge } from "@maple/views/kit/Display"

/** A formula's name chip (F1, F2...): an outline badge tinted in the formula series' colour. */
export const FormulaBadge = <M>(h: Html.H<M>, name: string) =>
	Badge(h, { variant: "outline", mono: true, className: "bg-chart-3/10 border-chart-3/30" }).children(name)
