import type { Html } from "effect/ui/html"
import { Badge } from "@maple/views/kit/Display"

/** A formula's name chip (F1, F2…) in the formula series' colour, as a query's letter chip is drawn. */
export const FormulaBadge = <M>(h: Html.H<M>, name: string) =>
	Badge(h, { variant: "chart-3", size: "dense", mono: true }).children(name)
