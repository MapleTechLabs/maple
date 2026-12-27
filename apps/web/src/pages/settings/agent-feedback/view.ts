/** The Agent feedback tab: its toolbar, the reports, and one open in place. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { AgentFeedbackImpact, AgentFeedbackKind, type AgentFeedbackReport } from "@maple/domain/http"
import { countLabel, EMPTY_VALUE } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { ListFooter } from "@maple/views/kit/ListFooter"
import type { MenuItemEntry } from "@maple/views/kit/MenuView"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { Select, type SelectEntry, SelectView } from "@maple/views/kit/Select"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { ExpandChevron } from "../../../kit/AuditMarks"
import { ListToolbar, ToolbarCount } from "../../../kit/ListToolbar"
import { REPLAY_BLOCK_CLASS } from "../../../kit/replay-privacy"
import { MutedRelativeTime, RelativeTime } from "../../../kit/RelativeTime"
import { SettingsSection } from "../../../kit/SettingsSection"
import { failureOf } from "../../../queries/result"
import {
	AgentFeedbackTabMessage as Msg,
	ALL,
	FEEDBACK_VIEWS,
	type FeedbackCtx,
	filtersOf,
	isFiltered,
	isWaitingOf,
	listOf,
	ReportAction,
	viewOf,
} from "./model"

type H = Html.H<Msg>
type Content = View.Content<Msg, unknown>

export const AGENT_FEEDBACK_DESCRIPTION =
	"What agents reported about Maple, from every organization in this region. Only Maple admins see this page."

const KIND = {
	bug: { label: "Bug", icon: "CircleWarningIcon" },
	feature_request: { label: "Feature request", icon: "SquarePlusIcon" },
	improvement: { label: "Improvement", icon: "ArrowTrendUpIcon" },
	documentation: { label: "Documentation", icon: "FileIcon" },
	praise: { label: "Praise", icon: "StarIcon" },
	other: { label: "Other", icon: "ChatBubbleIcon" },
} as const satisfies { readonly [Kind in AgentFeedbackKind]: { label: string; icon: IconName } }

const IMPACT = {
	blocking: { label: "Blocking", variant: "crit" },
	degraded: { label: "Degraded", variant: "warn" },
	minor: { label: "Minor", variant: "done" },
} as const satisfies {
	readonly [Impact in AgentFeedbackImpact]: { label: string; variant: "crit" | "warn" | "done" }
}

/** An agent that gave no name is called what it said it is. */
const AGENT_TYPE = {
	coding_agent: "Coding agent",
	autonomous_agent: "Autonomous agent",
	chat_assistant: "Chat assistant",
	ci: "CI agent",
	other: "Agent",
} as const satisfies { readonly [Type in AgentFeedbackReport["agent"]["type"]]: string }

const VIEW_LABELS = ["Open", "Done", "All"]

// --- toolbar -------------------------------------------------------------------------------------

const itemsOf = <Value extends string>(
	all: string,
	values: ReadonlyArray<Value>,
	labels: { readonly [Key in Value]: { readonly label: string } },
): ReadonlyArray<SelectEntry> => [
	{ _tag: "Item", item: { value: ALL, label: all } },
	...Arr.map(values, (value): SelectEntry => ({
		_tag: "Item",
		item: { value, label: labels[value].label },
	})),
]

const KIND_ENTRIES = itemsOf("All kinds", AgentFeedbackKind.literals, KIND)
const IMPACT_ENTRIES = itemsOf("All impacts", AgentFeedbackImpact.literals, IMPACT)

const FilterSelect = (
	h: H,
	options: Readonly<{
		id: string
		name: string
		value: string | undefined
		entries: ReadonlyArray<SelectEntry>
		onPick: (value: string) => Msg
	}>,
) =>
	Select(h, {
		key: options.id,
		props: { id: options.id, value: options.value ?? ALL, entries: options.entries },
		onEmit: { ChangedValue: ({ value }) => options.onPick(value) },
		view: (select) =>
			h.div.class("contents").children(
				SelectView(h, select, {
					entries: options.entries,
					ariaLabel: options.name,
					size: "sm",
					className: "h-7 w-32 min-w-0 text-xs max-sm:flex-1",
				}),
			),
	})

const Toolbar = (h: H, { model, props, reports }: FeedbackCtx) => {
	const filters = filtersOf(props.search)
	const list = listOf(reports)
	return ListToolbar(h, {
		className: "pb-0",
		leading: TabsView(h, {
			key: "agent-feedback-view-tabs",
			idBase: 0,
			values: FEEDBACK_VIEWS,
			selected: viewOf(props.search),
			labels: VIEW_LABELS,
			ariaLabel: "Filter reports by status",
			size: "sm",
			panel: () => undefined,
			onSelect: (value) => Msg.SelectedView({ value }),
		}),
		trailing: [
			SearchInput(h, {
				id: "agent-feedback-search",
				size: "sm",
				className: "w-52 max-sm:w-full",
				placeholder: "Search reports…",
				shortcutFocus: "search",
				value: model.searchDraft,
				onInput: (value) => Msg.ChangedSearchDraft({ value }),
				onClear: Msg.ChangedSearchDraft({ value: "" }),
			}),
			FilterSelect(h, {
				id: "agent-feedback-kind",
				name: `Kind: ${filters.kind === undefined ? "All kinds" : KIND[filters.kind].label}`,
				value: filters.kind,
				entries: KIND_ENTRIES,
				onPick: (value) => Msg.PickedKind({ value }),
			}),
			FilterSelect(h, {
				id: "agent-feedback-impact",
				name: `Impact: ${filters.impact === undefined ? "All impacts" : IMPACT[filters.impact].label}`,
				value: filters.impact,
				entries: IMPACT_ENTRIES,
				onPick: (value) => Msg.PickedImpact({ value }),
			}),
			...(list === null
				? []
				: [
						ToolbarCount(h).children(
							list.more._tag === "End"
								? countLabel(list.items.length, "report")
								: `${list.items.length}+ reports`,
						),
					]),
		],
	})
}

// --- reports -------------------------------------------------------------------------------------

const COL = {
	report: "min-w-0 flex-1",
	kind: "hidden w-32 shrink-0 @2xl:flex",
	impact: "hidden w-19 shrink-0 items-center @lg:flex",
	sent: "hidden w-16 shrink-0 text-right @lg:block",
}

const organizationLabel = (organization: AgentFeedbackReport["organization"]) =>
	organization.name ?? organization.id

const KindMark = (h: H, kind: AgentFeedbackKind, className: string) =>
	HStack(h, { gap: "1.5", align: "center", as: "span", className }).children(
		Icon(h, KIND[kind].icon, { size: 12, className: "text-foreground-subtle shrink-0" }),
		Typography(h, { size: "xs", tone: "muted", truncate: true }).children(KIND[kind].label),
	)

const ImpactMark = (h: H, impact: AgentFeedbackImpact | null) =>
	impact === null
		? Typography(h, { size: "xs", tone: "muted" }).children(EMPTY_VALUE)
		: Badge(h, { variant: IMPACT[impact].variant, size: "sm" }).children(IMPACT[impact].label)

const MetaLine = (h: H, report: AgentFeedbackReport) =>
	HStack(h, { align: "center", className: "min-w-0 flex-wrap gap-x-2 @lg:flex-nowrap" }).children(
		// Beside the title only while the Kind column is hidden.
		KindMark(h, report.kind, "shrink-0 @2xl:hidden"),
		report.relatedTo !== null &&
			TruncatedText(h, {
				mono: true,
				text: report.relatedTo,
				className: cn("max-w-64", typographyClass({ size: "2xs", tone: "muted" })),
			}),
		TruncatedText(h, {
			text: organizationLabel(report.organization),
			className: typographyClass({ size: "xs", tone: "muted" }),
		}),
	)

const agentLine = ({ agent }: AgentFeedbackReport): string => {
	const name = agent.name ?? AGENT_TYPE[agent.type]
	const versioned = agent.version === null ? name : `${name} ${agent.version}`
	return agent.model === null ? versioned : `${versioned} with ${agent.model}`
}

const isReportAction = Schema.is(ReportAction)

const menuItem = (value: ReportAction, label: string): MenuItemEntry<Msg> => ({ _tag: "Item", value, label })

const ReportMenu = (h: H, { props }: FeedbackCtx, report: AgentFeedbackReport) =>
	RowActionsMenu(h, {
		key: report.id,
		id: `agent-feedback-${report.id}`,
		label: `More actions for: ${report.summary}`,
		contentClassName: "w-auto max-w-72",
		entries: [
			...(filtersOf(props.search).organizationId === undefined
				? [menuItem("filter-organization", `Only show ${organizationLabel(report.organization)}`)]
				: []),
			menuItem("copy-report", "Copy report ID"),
			menuItem("copy-organization", "Copy organization ID"),
			menuItem("copy-user", "Copy user ID"),
		],
		onEmit: (event) =>
			event._tag === "SelectedItem" && isReportAction(event.value)
				? Msg.PickedAction({ id: report.id, action: event.value })
				: undefined,
	})

/** What the agent wrote, as it wrote it: plain text with its line breaks. */
const TextBlock = (h: H, label: string, text: string) =>
	VStack(h, { gap: "1", className: "max-w-170" }).children(
		Eyebrow(h, {}, [label]),
		Typography(h, {
			as: "p",
			size: "sm",
			className: "font-prose whitespace-pre-wrap wrap-anywhere",
		}).children(text),
	)

const StatusActions = (h: H, { model, props }: FeedbackCtx, report: AgentFeedbackReport) => {
	const { done } = report
	return HStack(h, { gap: "3", align: "center", wrap: true, shrink: true }).children(
		Button(
			h,
			{
				variant: "outline",
				size: "sm",
				isLoading: model.saving.includes(report.id),
			},
			done === null ? [Icon(h, "CheckIcon"), "Mark as done"] : ["Reopen"],
		).on("click", Msg.ClickedStatus({ id: report.id, status: done === null ? "done" : "open" })),
		done !== null &&
			Typography(h, { size: "xs", tone: "muted" }).children(
				"Done ",
				RelativeTime(h, { value: done.at, nowMs: props.nowMs, timeZone: props.timeZone }),
				` by ${done.by.name ?? done.by.id}`,
			),
	)
}

const ReportDetail = (h: H, ctx: FeedbackCtx, report: AgentFeedbackReport) =>
	VStack(h, { gap: "4", className: "px-4 pt-1 pb-4 @lg:pl-9" }).children(
		TextBlock(h, "Reason", report.reason),
		report.details !== null && TextBlock(h, "Details", report.details),
		HStack(h, { gap: "3", align: "center", justify: "between", wrap: true }).children(
			StatusActions(h, ctx, report),
			HStack(h, { gap: "2", align: "center", shrink: true }).children(
				TruncatedText(h, {
					text: agentLine(report),
					className: typographyClass({ size: "xs", tone: "muted" }),
				}),
				ReportMenu(h, ctx, report),
			),
		),
	)

const ReportRow = (h: H, ctx: FeedbackCtx, report: AgentFeedbackReport) => {
	const isExpanded = ctx.model.expanded.includes(report.id)
	const detailId = `agent-feedback-detail-${report.id}`
	const sent = { value: report.createdAt, nowMs: ctx.props.nowMs, timeZone: ctx.props.timeZone }
	return h.div
		.class(isExpanded ? "bg-surface-faint" : undefined)
		.key(report.id)
		.children(
			HStack(h, {
				gap: "3",
				align: "center",
				className: "hover:bg-surface-sunken active:bg-surface-sunken relative w-full px-4 py-2.5",
			}).children(
				Pressable(h, {
					label: `${isExpanded ? "Hide" : "Show"} report: ${report.summary}`,
					className:
						"focus-visible:ring-ring absolute inset-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset",
				})
					.attrs({ "aria-expanded": isExpanded ? "true" : "false", "aria-controls": detailId })
					.on("click", Msg.ToggledReport({ id: report.id })),
				HStack(h, { gap: "2", align: "start", className: COL.report }).children(
					h.span.class("mt-1 shrink-0").children(ExpandChevron(h, isExpanded)),
					VStack(h, { gap: "0.5", shrink: true }).children(
						Typography(h, {
							size: "sm",
							weight: "medium",
							className: isExpanded ? "wrap-anywhere" : "truncate",
						}).children(report.summary),
						MetaLine(h, report),
						// A phone has no room for the two columns: they end the row's text.
						HStack(h, { gap: "2", align: "center", className: "pt-0.5 @lg:hidden" }).children(
							report.impact !== null && ImpactMark(h, report.impact),
							MutedRelativeTime(h, sent),
						),
					),
				),
				KindMark(h, report.kind, COL.kind),
				h.span.class(COL.impact).children(ImpactMark(h, report.impact)),
				h.span.class(COL.sent).children(MutedRelativeTime(h, { ...sent, variant: "short" })),
			),
			isExpanded && h.div.id(detailId).children(ReportDetail(h, ctx, report)),
		)
}

const HeaderRow = (h: H) =>
	h.div
		.class("hidden items-center gap-3 px-4 py-2 @lg:flex")
		.attr("aria-hidden", "true")
		.children(
			Eyebrow(h, { className: cn(COL.report, "pl-5") }, ["Report"]),
			Eyebrow(h, { className: COL.kind }, ["Kind"]),
			Eyebrow(h, { className: COL.impact }, ["Impact"]),
			Eyebrow(h, { className: COL.sent }, ["Sent"]),
		)

const NONE = {
	open: { title: "No open feedback", description: "New reports from agents show up here." },
	done: { title: "Nothing marked as done", description: "Reports you mark as done move here." },
	all: { title: "No feedback yet", description: "New reports from agents show up here." },
}

const ListBody = (h: H, ctx: FeedbackCtx): Content => {
	const list = listOf(ctx.reports)
	const failure = failureOf(ctx.reports)
	if (list === null)
		return failure === null
			? SkeletonList(h, { rows: 5, rowClassName: "h-[44px]", gap: "2", className: "p-4" })
			: ErrorState(h, {
					failure,
					title: "Couldn't load agent feedback",
					onRetry: Msg.ClickedRetry(),
					className: "border-0",
				})
	if (list.items.length > 0)
		return h.div
			.class("divide-border divide-y")
			.children(HeaderRow(h), ...Arr.map(list.items, (report) => ReportRow(h, ctx, report)))
	if (isFiltered(filtersOf(ctx.props.search)))
		return FilteredEmpty(h, {
			noun: "reports",
			description: "",
			onClear: Msg.ClickedClearFilters(),
			className: "py-8",
		})
	const none = NONE[viewOf(ctx.props.search)]
	return Empty(h, "py-8").children(
		EmptyHeader(h).children(
			EmptyMedia(h, { variant: "icon" }).children(Icon(h, "ChatBubbleIcon")),
			EmptyTitle(h).children(none.title),
			EmptyDescription(h).children(none.description),
		),
	)
}

/** The organization the list is narrowed to, by name once one of its reports is on screen. */
const OrganizationChip = (h: H, { props, reports }: FeedbackCtx): ReadonlyArray<Content> => {
	const { organizationId } = filtersOf(props.search)
	if (organizationId === undefined) return []
	const name = Option.match(
		Arr.findFirst(listOf(reports)?.items ?? [], (report) => report.organization.id === organizationId),
		{
			onNone: () => organizationId,
			onSome: ({ organization }) => organizationLabel(organization),
		},
	)
	return [
		HStack(h, { gap: "1.5", wrap: true, className: REPLAY_BLOCK_CLASS }).children(
			RemovableChip(h, {
				leading: Typography(h, {}).children("Organization"),
				label: name,
				onRemove: Msg.RemovedOrganization(),
			}),
		),
	]
}

/** Under a list that is on screen: what went wrong reading it again, else Load more. */
const ListEnd = (h: H, { reports }: FeedbackCtx): ReadonlyArray<Content> => {
	const list = listOf(reports)
	if (list === null) return []
	const moreFailure = list.more._tag === "Failed" ? list.more.error : null
	const failure = moreFailure ?? failureOf(reports)
	if (failure !== null)
		return [
			ErrorState(h, {
				variant: "row",
				failure,
				title:
					moreFailure === null ? "Couldn't refresh agent feedback" : "Couldn't load more reports",
				onRetry: Msg.ClickedRetry(),
			}),
		]
	return Arr.fromNullishOr(
		list.more._tag === "End"
			? null
			: ListFooter(h, {
					shown: list.items.length,
					noun: "reports",
					hasMore: true,
					isLoading: isWaitingOf(reports),
					align: "start",
					className: "justify-start p-0",
					onLoadMore: Msg.ClickedLoadMore(),
				}),
	)
}

export const agentFeedbackTabView = (h: H, ctx: FeedbackCtx) => {
	const isWaiting = isWaitingOf(ctx.reports)
	const hasList = listOf(ctx.reports) !== null
	return SettingsSection<Msg, unknown>(
		h,
		{ id: "agent-feedback-heading", title: "Agent feedback", isLead: true, framed: false },
		[
			Toolbar(h, ctx),
			...OrganizationChip(h, ctx),
			Panel(h, {
				className: cn(
					"@container",
					// Other organizations' words stay out of our own session replays.
					REPLAY_BLOCK_CLASS,
					AsyncResult.isFailure(ctx.reports) && !hasList && "border-dashed",
					refreshingClass(isWaiting && hasList),
				),
			})
				.attr("aria-busy", isWaiting ? "true" : "false")
				.children(ListBody(h, ctx)),
			...ListEnd(h, ctx),
		],
	)
}
