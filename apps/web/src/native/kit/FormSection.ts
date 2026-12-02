// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type * as Policy from "@maple/domain/policy"
import { cn } from "@maple/ui/lib/utils"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { denialReason } from "../../page/kit/session-grants"
import { DashboardPage } from "./DashboardPage"

// The form page pieces of `page/kit/form-section` (Effect UI), same markup: a row of a form card,
// the card, the scroller above the action bar, the bar, and the page a viewer without the right sees.

/** One row of a form card: what it sets on the left (a title and a hint) and its controls on the right. */
export const FormSection = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	options: Readonly<{
		title: string
		hint?: string | undefined
		/** The controls sit lower than a text input's top, so a one-line control centres on the title. */
		isCompact?: boolean | undefined
		className?: string | undefined
	}>,
	children: C,
) =>
	h.section
		.attrs({
			"aria-label": options.title,
			class: cn(
				"grid gap-x-8 gap-y-2 px-4 py-4 @min-[36rem]/form:grid-cols-[136px_minmax(0,1fr)]",
				options.className,
			),
		})
		.children(
			h.div
				.class(
					cn(
						"flex flex-col gap-0.5",
						options.isCompact === true ? "@min-[36rem]/form:pt-1.5" : "@min-[36rem]/form:pt-2",
					),
				)
				.children(
					Heading(h, { level: 3, variant: "subsection" }).children(options.title),
					options.hint !== undefined &&
						Typography(h, { size: "xs", tone: "muted", as: "p" }).children(options.hint),
				),
			h.div.class("flex min-w-0 flex-col gap-3").children(children),
		)

/** A form page's scroller above its action bar, the page's own scroll area. */
export const FormScrollArea = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	children: C,
	className?: string,
) =>
	h.div
		.attrs({ "data-slot": "page-scroll-area", class: cn("min-h-0 flex-1 overflow-auto p-4", className) })
		.children(children)

/** The bordered card a form's sections sit in, ruled between them. */
export const FormCard = <M, const C extends View.Children<M>>(
	h: Html.H<M>,
	children: C,
	className?: string,
) => DividedList(h, { as: "div", className: cn("@container/form bg-card", className) }).children(children)

/**
 * Pinned under a form's scroller: "Ready to save" or what still blocks saving, then the actions,
 * with an optional notice above.
 */
export const FormActionBar = <M>(
	h: Html.H<M>,
	options: Readonly<{
		/** What still blocks saving, one sentence each; empty is ready. */
		issues: ReadonlyArray<string>
		actions: View.Children<M, never>
		/** The last save's failure, above the row. */
		notice?: View.Content<M> | null | undefined
		/** The form's width, so the bar's ends line up with the card. */
		widthClass?: string | undefined
	}>,
) =>
	h.div.class("shrink-0 border-t bg-background px-4 py-3").children(
		options.notice ?? null,
		h.div
			.class(
				cn(
					"flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between sm:gap-4",
					options.widthClass,
				),
			)
			.children(
				options.issues.length === 0
					? HStack(h, {
							gap: "1.5",
							as: "span",
							className: typographyClass({ size: "xs", className: "text-severity-info" }),
						}).children(Icon(h, "CheckIcon", { size: 14 }), "Ready to save")
					: h.p
							.attrs({
								"aria-label": "Fix before saving",
								class: hstackClass({
									gap: "1.5",
									align: "start",
									shrink: true,
									className: typographyClass({ size: "xs", tone: "muted" }),
								}),
							})
							.children(
								Icon(h, "CircleWarningIcon", {
									size: 14,
									className: "mt-px shrink-0 text-severity-warn",
								}),
								h.span.children(
									"Fix before saving: ",
									Arr.flatMap(options.issues, (issue, index) => [
										index === 0 ? null : " ",
										h.span.key(issue).class("text-foreground").children(issue),
									]),
								),
							),
				HStack(h, { gap: "2", className: "shrink-0 self-end sm:self-auto" }).children(
					options.actions,
				),
			),
	)

/** What a form shows a viewer whose role lacks the `permission` saving it needs, and a way back. */
export const ManagersOnlyPage = <M>(
	h: Html.H<M>,
	options: Readonly<{
		header: Readonly<{ title: string; description: string }>
		permission: Policy.Permission
		back: Readonly<{ href: string; label: string }>
	}>,
) =>
	DashboardPage(h, options.header, [
		Alert(h, { variant: "info" }).children(
			Icon(h, "ShieldIcon"),
			AlertTitle(h).children("Your role can't change this"),
			AlertDescription(h).children(denialReason(options.permission)),
		),
		h.div.children(LinkButton(h, { variant: "outline", href: options.back.href }, [options.back.label])),
	])
