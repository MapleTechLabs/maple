// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { Button } from "@maple/views/kit/Button"

/** The dashed "+N more" after a row of chips, sized like the chips it follows, not like a toolbar button. */
export const MoreChipsButton = <M>(h: Html.H<M>, hiddenCount: number) =>
	Button(h, { variant: "dashed", size: "xs", className: "h-auto py-0.5 text-xs font-normal sm:h-auto" }, [
		`+${hiddenCount} more`,
	])
