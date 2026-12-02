// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The connect flow's sticky footer (Effect UI), as `page/sources/new/view-footer`: Back on the left,
 * the step's hint and its actions on the right. The page and the drawer's sheet panel pad it into place.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { ActionBar } from "@maple/views/kit/ActionBar"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Typography } from "@maple/views/kit/Typography"

export type FlowFooterOptions<M> = Readonly<{
	/** Null on a step with no way back (the source already exists). */
	back: M | null
	hint: string
	actions: ReadonlyArray<View.Content<M>>
}>

export const FlowFooter = <M>(h: Html.H<M>, options: FlowFooterOptions<M>) =>
	ActionBar(h, {
		label: "Step actions",
		as: "footer",
		leading:
			options.back === null
				? []
				: [
						Button(h, { variant: "outline", size: "sm" }, [
							Icon(h, "ArrowLeftIcon", { size: 14 }),
							"Back",
						]).on("click", options.back),
					],
		actions: [
			Typography(h, { size: "xs", tone: "muted", className: "hidden @2xl/page:inline" }).children(
				options.hint,
			),
			...options.actions,
		],
	})
