// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Kbd } from "@maple/views/kit/Display"
import { FormDialog } from "@maple/views/kit/FormDialog"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Panel } from "@maple/views/kit/Panel"
import { HStack } from "@maple/views/kit/Stack"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"

// The pieces around a list page's advanced filter dialog (Effect UI), as `page/kit/advanced-filter`.

export { ADVANCED_TEXTAREA_CLASS } from "../../page/kit/advanced-filter"

/** The Advanced filter header button with its `F` hint, tinted while a clause is applied. */
export const AdvancedFilterButton = <M>(h: Html.H<M>, options: Readonly<{ isActive: boolean; onClick: M }>) =>
	Button(h, { variant: options.isActive ? "secondary" : "outline", size: "sm", className: "gap-2" }, [
		Icon(h, "FilterIcon", { className: options.isActive ? "text-primary" : "text-muted-foreground" }),
		h.span.children("Advanced filter"),
		Kbd(h).children("F"),
	]).on("click", options.onClick)

/** The applied clause above the list, with its clear button. */
export const AppliedWhereClause = <M>(h: Html.H<M>, options: Readonly<{ whereClause: string; onClear: M }>) =>
	Panel(h, {
		tone: "muted",
		className: "mb-4 flex-row items-center justify-between gap-2 px-3 py-2",
	}).children(
		HStack(h, { gap: "2", shrink: true }).children(
			Icon(h, "FilterIcon", { className: "size-3.5 shrink-0 text-primary" }),
			TruncatedText(h, {
				text: options.whereClause,
				mono: true,
				className: typographyClass({ size: "xs", tone: "foreground" }),
			}),
		),
		IconButton(
			h,
			{
				label: "Clear filter",
				size: "icon-xs",
				className: typographyClass({ tone: "muted", hoverTone: "foreground", className: "shrink-0" }),
			},
			[Icon(h, "XmarkIcon")],
		).on("click", options.onClear),
	)

/** The clauses the parser dropped, under the editor. */
const WhereClauseWarnings = <M>(h: Html.H<M>, warnings: ReadonlyArray<string>) =>
	warnings.length === 0
		? null
		: Alert(h, { variant: "warn", size: "sm", className: "mt-2" }).children(
				Icon(h, "CircleWarningIcon", { size: 14 }),
				AlertDescription(h, "text-severity-warn").children(
					h.ul.class("space-y-1").children(Arr.map(warnings, (warning) => h.li.children(warning))),
				),
			)

export type AdvancedFilterDialogOptions<M, R = never> = Readonly<{
	id: string
	open: boolean
	onClose: M
	description: View.Children<M, never>
	onSubmit: M
	onClear: M
	editor: View.Content<M, R>
	warnings: ReadonlyArray<string>
}>

/** The Advanced filter dialog: the page's editor and warnings, Apply and Clear. */
export const AdvancedFilterDialog = <M, R = never>(
	h: Html.H<M>,
	options: AdvancedFilterDialogOptions<M, R>,
) =>
	FormDialog(h, {
		id: options.id,
		open: options.open,
		onClose: options.onClose,
		title: "Advanced filter",
		description: options.description,
		className: "sm:max-w-3xl",
		panelClassName: "space-y-0",
		onSubmit: options.onSubmit,
		submitLabel: "Apply filter",
		footerStart: Button(h, { variant: "ghost" }, ["Clear filter"]).on("click", options.onClear),
		fields: [options.editor, WhereClauseWarnings(h, options.warnings)],
	})
