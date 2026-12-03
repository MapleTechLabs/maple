// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The investigations list's first-run hero, its empty states and the triage budget notice. */
import type { AiCardGate } from "@maple/domain/billing"
import * as Policy from "@maple/domain/policy"
import type { Html } from "@effect/ui/html"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { LinkButton } from "@maple/views/kit/Button"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { PageTitle } from "@maple/views/kit/PageLayout"
import { Pressable } from "@maple/views/kit/Pressable"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { Spaced } from "@maple/views/kit/Spaced"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../../../../route"
import { AiCardNotice } from "../../../kit/AiCardGate"
import { GatedLinkButton } from "../../../kit/GatedControl"
import { InvestigateBar } from "../../../kit/InvestigationMarks"
import { PageDocsLink } from "../../../kit/SignalEmptyState"
import type { TriageBudget } from "../../../queries/investigations"
import type { HubView } from "./derive"
import { ListMessage } from "./messages"

type H = Html.H<ListMessage>

export type BarState = Readonly<{ subject: string; isCreating: boolean }>

export const Bar = (h: H, bar: BarState, isAccent = false, placeholder?: string) =>
	InvestigateBar(h, {
		value: bar.subject,
		onInput: (value) => ListMessage.ChangedSubject({ value }),
		onSubmit: ListMessage.SubmittedSubject(),
		isBusy: bar.isCreating,
		isAccent,
		placeholder,
	})

export const HubEmpty = (h: H, view: HubView, isFiltered: boolean, canRun: boolean) => {
	if (isFiltered)
		return FilteredEmpty(h, {
			noun: "investigations",
			description: `Nothing in ${view === "active" ? "Active" : "History"} matches the kind or search you picked.`,
			onClear: ListMessage.ClickedClearFilters(),
		})
	return Empty(h).children(
		EmptyHeader(h).children(
			EmptyTitle(h).children(
				view === "active" ? "Nothing under investigation" : "No finished investigations yet",
			),
			EmptyDescription(h).children(
				view === "active"
					? `${canRun ? "Start one above, or open an issue and choose Start investigation. " : ""}When an alert rule fires, Maple opens one on its own.`
					: "Investigations you resolve, and any that fail, stay here for reference.",
			),
		),
		EmptyContent(h).children(PageDocsLink(h, "incidents")),
	)
}

const HERO_SUGGESTIONS = [
	"Why did checkout latency spike this afternoon?",
	"What changed before the last error burst?",
	"Which service is slowest right now, and why?",
]

const NoTracesPrompt = (h: H) =>
	HStack(h, {
		align: "center",
		wrap: true,
		className: "gap-x-4 gap-y-2 text-sm text-muted-foreground",
	}).children(
		h.span.children("Investigations read your telemetry. Send traces first."),
		LinkButton(
			h,
			{
				size: "sm",
				className: "gap-2",
				href: hrefOf(AppRoute.Settings({ search: { tab: "ingestion" } })),
			},
			[Icon(h, "ConnectionIcon"), "Set up tracing"],
		),
		PageDocsLink(h, "instrumentation", "Setup guide"),
	)

/** The first-run page: what investigations do, the bar, and three questions to start from. */
export const HubHero = (
	h: H,
	options: Readonly<{ bar: BarState; hasNoTraces: boolean; aiCardGate: AiCardGate | null }>,
) => {
	const gate = options.aiCardGate
	return VStack(h, {
		gap: "5",
		justify: "center",
		className: "mx-auto min-h-full w-full max-w-2xl py-16",
	}).children(
		Eyebrow(h, { tone: "primary" }, ["Investigations"]),
		HStack(h, { align: "start", wrap: true, as: "header", className: "gap-x-6 gap-y-3" }).children(
			Spaced(h, { space: "1", fill: true }).children(
				HStack(h, { gap: "3", align: "baseline", wrap: true }).children(
					PageTitle(h, { className: "min-w-0 whitespace-normal" }).children(
						"Ask, and Maple goes and finds out.",
					),
				),
				h.p
					.class("max-w-2xl text-sm text-muted-foreground")
					.children(
						"One agent reads the traces, logs and metrics around it, tests the likely explanations (deploys, dependencies, saturation, traffic) and comes back with a cause, the evidence for it, and what it ruled out.",
					),
			),
		),
		options.hasNoTraces ? NoTracesPrompt(h) : null,
		// Waiting on a card, the notice takes the bar's place and nothing offers to start.
		gate === null
			? Bar(h, options.bar, true, "A service, a symptom, a question…")
			: AiCardNotice(h, gate),
		VStack(h, { gap: "2", as: "ul" }).children(
			Arr.map(HERO_SUGGESTIONS, (suggestion) =>
				h.li.key(suggestion).children(
					Pressable(h, {
						isDisabled: options.bar.isCreating || gate !== null,
						className:
							"flex w-full items-center gap-3 rounded-md border bg-card px-3.5 py-2.5 text-left text-sm text-foreground hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken disabled:opacity-64",
					})
						.on("click", ListMessage.ClickedSuggestion({ title: suggestion }))
						.children(
							Typography(h, { tone: "muted", className: "shrink-0" })
								.attr("aria-hidden", "true")
								.children("›"),
							suggestion,
						),
				),
			),
		),
		HStack(h, {
			align: "baseline",
			wrap: true,
			className: "gap-x-4 gap-y-2 text-sm text-muted-foreground",
		}).children(
			h.p
				.class(hstackClass({ gap: "2", align: "baseline" }))
				.children(
					StatusDot(h, { tone: "custom", className: "translate-y-[-2px] bg-primary" }),
					"When an alert rule fires, Maple opens an investigation on its own. Those land here too.",
				),
			h.a
				.attrs({
					href: hrefOf(AppRoute.AlertsCreate({ search: {} })),
					class: typographyClass({ tone: "foreground", hoverUnderline: true }),
				})
				.children("Create an alert rule"),
			PageDocsLink(h, "incidents"),
		),
	)
}

/** While the daily budget has paused automatic triage: why, until when, and where to raise it. */
export const BudgetNotice = (
	h: H,
	budget: TriageBudget | null,
	grants: ReadonlyArray<Policy.Permission>,
	timeZone: string,
) => {
	if (budget === null || !budget.enabled || !budget.ordinaryPaused) return null
	const resets =
		budget.resumesAt === null
			? ["."]
			: [
					"; it resets ",
					Timestamp(h, {
						value: budget.resumesAt,
						timeZone,
						label: formatTimestampInTimezone(toEpochMs(budget.resumesAt), {
							timeZone,
							style: "range",
						}),
					}),
					".",
				]
	const spent =
		budget.pausedDimension === "runs" || budget.pausedDimension === "runs_reserved"
			? "Today's investigation limit is reached"
			: "Today's model budget is spent"
	// The limit lives on the AI settings tab; raising it needs `ai_triage:configure`.
	return Alert(h, { variant: "warn", className: "mb-4" }).children(
		AlertTitle(h, "text-foreground").children(
			budget.priorityPaused
				? "Automatic triage paused"
				: "Automatic triage paused for routine incidents",
		),
		AlertDescription(h).children(
			h.span.children(
				spent,
				...resets,
				" ",
				budget.priorityPaused
					? "Nothing new will start until then."
					: "High and critical incidents still start.",
			),
		),
		AlertAction(h).children(
			GatedLinkButton(
				h,
				{ grants },
				"ai_triage:configure",
				{ size: "sm", variant: "ghost", href: hrefOf(AppRoute.Settings({ search: { tab: "ai" } })) },
				["Raise the limit"],
			),
		),
	)
}
