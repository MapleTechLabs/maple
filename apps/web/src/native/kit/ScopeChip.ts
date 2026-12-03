// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"

// What a panel is scoped to (Effect UI), as `page/infra-integrations/kit/scope-chip`. With an
// explanation it is a trigger of the app's delegated tooltip, which shows the explanation.

export type ScopeChipOptions = Readonly<{
	tone?: "default" | "muted" | undefined
	className?: string | undefined
	/** The trigger's id and the explanation its tooltip shows. */
	explanation?: Readonly<{ id: string; text: string }> | undefined
}>

export const ScopeChip = <M>(h: Html.H<M>, options: ScopeChipOptions) => {
	const chipClass = cn(
		"bg-surface-well font-normal",
		options.tone === "muted" ? "text-foreground-subtle" : "text-muted-foreground",
		options.className,
	)
	const explanation = options.explanation
	return explanation === undefined
		? Badge(h, { variant: "meta", size: "xs", mono: true, className: chipClass })
		: Badge(h, {
				variant: "meta",
				size: "xs",
				mono: true,
				className: cn(chipClass, "cursor-default"),
			}).attrs({
				...tooltipTrigger(explanation.text),
				"data-base-ui-tooltip-trigger": "",
				"data-slot": "tooltip-trigger",
				id: explanation.id,
			})
}
