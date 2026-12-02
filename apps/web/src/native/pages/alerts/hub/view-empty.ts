// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { DocsLink } from "@maple/views/kit/DocsLink"
import { cn } from "@maple/ui/lib/utils"
import { cardButtonClass } from "@maple/views/ui/card-button"
import { alertsHref, createHref } from "../../../../page/kit/alert-links"
import {
	ALERT_TEMPLATES,
	type AlertTemplate,
	type AlertTemplateId,
} from "../../../../page/alerts/shared/templates"
import { Array as Arr, Record as Rec } from "effect"
import type { Html } from "@effect/ui/html"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { EmptyActions } from "@maple/views/kit/SignalEmptyState"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

const TILE_TONE = new Map<AlertTemplateId, { glyph: string; hoverBorder: string }>([
	[
		"high_error_rate",
		{
			glyph: "bg-chart-error/10 text-chart-error",
			hoverBorder: "hover:border-chart-error/50 active:border-chart-error/50",
		},
	],
	[
		"slow_p95",
		{
			glyph: "bg-chart-p95/10 text-chart-p95",
			hoverBorder: "hover:border-chart-p95/50 active:border-chart-p95/50",
		},
	],
	[
		"slow_p99",
		{
			glyph: "bg-chart-p99/10 text-chart-p99",
			hoverBorder: "hover:border-chart-p99/50 active:border-chart-p99/50",
		},
	],
	[
		"low_apdex",
		{
			glyph: "bg-chart-apdex/10 text-chart-apdex",
			hoverBorder: "hover:border-chart-apdex/50 active:border-chart-apdex/50",
		},
	],
	[
		"throughput_drop",
		{
			glyph: "bg-chart-throughput/10 text-chart-throughput",
			hoverBorder: "hover:border-chart-throughput/50 active:border-chart-throughput/50",
		},
	],
])

export type EmptyStateOptions<M> = Readonly<{
	canEdit: boolean
	hasDestinations: boolean
	serviceName: string | undefined
	/** Set on `/alerts` for admins; otherwise the button links to Routing. */
	onAddDestination: M | undefined
}>

export const alertsEmptyState = <M>(h: Html.H<M>, options: EmptyStateOptions<M>) => {
	const needsDestination = !options.hasDestinations
	const description = !options.canEdit
		? "Ask an admin to create the first alert rule."
		: needsDestination
			? "A rule opens an incident when a signal crosses a threshold, and sends it somewhere. Pick the somewhere first."
			: "A threshold rule opens an incident the moment a signal crosses it. Start from a common one:"
	return Empty(h, "py-12").children(
		quietMonitor(h),
		EmptyHeader(h).children(
			EmptyTitle(h).children(
				needsDestination ? "Two steps to your first alert" : "No rules are watching yet",
			),
			EmptyDescription(h).children(description),
		),
		options.canEdit ? [adminSteps(h, options, needsDestination)] : [DocsLink(h, "alertRules")],
	)
}

const adminSteps = <M>(h: Html.H<M>, options: EmptyStateOptions<M>, needsDestination: boolean) =>
	VStack(h, { gap: "4", align: "center", className: "w-full max-w-3xl" }).children(
		needsDestination ? [destinationStep(h, options.onAddDestination), ruleStepHeader(h)] : [],
		h.div
			.class("grid w-full grid-cols-1 gap-2 sm:grid-cols-2 lg:grid-cols-3")
			.children(Arr.map(ALERT_TEMPLATES, (template) => templateTile(h, template, options.serviceName))),
		EmptyActions(h).children(
			LinkButton(
				h,
				{ variant: "ghost", size: "sm", href: createHref({ serviceName: options.serviceName }) },
				[Icon(h, "PlusIcon"), "Start from scratch"],
			),
			DocsLink(h, "alertRules"),
		),
	)

const destinationStep = <M>(h: Html.H<M>, onAddDestination: M | undefined) =>
	HStack(h, {
		gap: "3",
		align: "center",
		className: "w-full rounded-md border border-primary-a4 bg-primary-a1 p-3 text-left",
	}).children(
		stepBadge(h, 1),
		h.div
			.class("min-w-0 flex-1")
			.children(
				Typography(h, { size: "sm", weight: "medium", as: "p" }).children("Add a destination"),
				Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
					"Slack, Discord, PagerDuty, Telegram, email or a webhook. Rules notify these.",
				),
				DocsLink(h, "destinations", "Destination setup"),
			),
		onAddDestination === undefined
			? LinkButton(h, { size: "sm", href: alertsHref({}, "routing") }, [
					Icon(h, "PaperPlaneIcon"),
					"Add destination",
				])
			: Button(h, { size: "sm" }, [Icon(h, "PaperPlaneIcon"), "Add destination"]).on(
					"click",
					onAddDestination,
				),
	)

const ruleStepHeader = <M>(h: Html.H<M>) =>
	HStack(h, { gap: "3", align: "center", className: "w-full px-1 text-left" }).children(
		stepBadge(h, 2),
		Typography(h, { size: "sm", weight: "medium", as: "p" }).children("Create a rule"),
		Typography(h, { size: "xs", tone: "muted" }).children("Start from a common one:"),
	)

const stepBadge = <M>(h: Html.H<M>, n: number) =>
	HStack(h, {
		align: "center",
		justify: "center",
		as: "span",
		className: "size-6 shrink-0 rounded-full bg-primary-a2 font-mono text-xs font-semibold text-primary",
	}).children(String(n))

const templateTile = <M>(h: Html.H<M>, template: AlertTemplate, serviceName: string | undefined) => {
	const tone = TILE_TONE.get(template.id)
	return h.a
		.class(cardButtonClass(false, cn("flex flex-col gap-1.5 p-3", tone?.hoverBorder)))
		.attr("href", createHref({ template: template.id, serviceName }))
		.children(
			HStack(h, { gap: "2" }).children(
				h.span
					.class(cn("flex size-6 shrink-0 items-center justify-center rounded-md", tone?.glyph))
					.children(Icon(h, template.icon, { size: 14 })),
				Typography(h, { size: "sm", weight: "medium" }).children(template.title),
			),
			InlineCode(h, { size: "2xs", tone: "muted", className: "self-start" }).children(template.summary),
		)
}

const svgAttrs = <M>(h: Html.H<M>, entries: Readonly<Record<string, string>>) =>
	Arr.map(
		Rec.toEntries(entries),
		([name, value]) => h.Attribute(name, value),
		// EUI-TODO: h.Attribute outside an element's attribute list: move it onto the element's chain
	)

/** A steady signal below the dashed threshold a rule would place. */
const quietMonitor = <M>(h: Html.H<M>) =>
	h.div
		.class("relative w-full max-w-[300px] overflow-hidden rounded-md border bg-surface-well p-4")
		.children(
			h.svg
				// EUI-TODO: attributes `svgAttrs(h, { viewBox: "0 0 300 84", class: "w-full", role: "img", "aria-label": "No threshold is watching yet", })` are not a literal list; chain them by hand
				.children(
					h.title("A steady signal running below an unset alert threshold"),
					h.g
						// EUI-TODO: attributes `svgAttrs(h, { class: "infra-ref-line" })` are not a literal list; chain them by hand
						.children(
							h.line,
							// EUI-TODO: attributes `svgAttrs(h, { x1: "10", y1: "26", x2: "290", y2: "26", class: "stroke-primary", "stroke-width": "1.5", opacity: "0.55", })` are not a literal list; chain them by hand
						),
					h.polyline,
					// EUI-TODO: attributes `svgAttrs(h, { points: "10,60 30,58 48,61 66,57 86,60 104,58 124,61 142,59 160,57 178,60 196,58 214,61 232,58 250,60 268,58 290,59", fill: "none", class: "stroke-muted-foreground", "stroke-width": "1.75", "stroke-linecap": "square", "stroke-linejoin": "round", opacity: "0.7", })` are not a literal list; chain them by hand
					h.circle,
					// EUI-TODO: attributes `svgAttrs(h, { cx: "290", cy: "59", r: "4", class: "fill-primary", opacity: "0.5" })` are not a literal list; chain them by hand
					h.circle,
					// EUI-TODO: attributes `svgAttrs(h, { cx: "290", cy: "59", r: "2.5", class: "fill-primary" })` are not a literal list; chain them by hand
				),
		)
