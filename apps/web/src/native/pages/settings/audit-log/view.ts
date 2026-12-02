// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Audit log tab: its toolbar, the entries grouped by day, and Load more. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { auditActionLabel, auditResourceLabel, isAuditAccessAction } from "@maple/domain/audit-actions"
import type { AuditActorType } from "@maple/domain/http"
import type { V2AuditLogEntry } from "@maple/domain/http/v2"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { initialsFrom } from "@maple/ui/lib/initials"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { cn } from "@maple/ui/lib/utils"
import { AvatarFallback, Badge } from "@maple/views/kit/Display"
import { Empty, EmptyDescription, EmptyHeader, EmptyMedia, EmptyTitle } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { RefreshButton } from "@maple/views/kit/RefreshButton"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { FilteredEmpty } from "@maple/views/kit/SignalEmptyState"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, DateTime, Option, Predicate, String as Str } from "effect"
import { dayKey } from "../../../../page/kit/day-label"
import { ACTOR_ICONS, auditActionIcon, SOURCE_ICONS } from "../../../../page/settings/audit-log/icons"
import {
	auditLogKindOf,
	hasAuditLogFilters,
	parseAuditLogSearch,
} from "../../../../page/settings/kit/audit-log-filters"
import { auditActorName, auditResourceDisplay } from "../../../../page/settings/kit/audit-log-resource"
import { DayEyebrow, ExpandChevron } from "../../../kit/AuditMarks"
import { RelativeTime } from "../../../kit/RelativeTime"
import { SettingsSection } from "../../../kit/SettingsSection"
import type { PersonOption } from "../../../queries/settings-audit"
import {
	type AuditCtx,
	type AuditListView,
	AuditLogTabMessage as Msg,
	entryRowId,
	failureOf,
	isWaitingOf,
	listOf,
	memberName,
	membersOf,
} from "./model"
import { ACTOR_BADGES, AuditDetail, DeniedBadge, resourceHref, SOURCE_LABELS } from "./view-detail"
import {
	ACTOR_FILTERS,
	FilterChips,
	FilterRow,
	KIND_OPTIONS,
	LookupField,
	OUTCOME_FILTERS,
	withGlyphs,
} from "./view-toolbar"

type H = Html.H<Msg>
type Content = View.Content<Msg, unknown>

const COL = {
	time: "flex w-22 shrink-0 items-center gap-2",
	actor: "min-w-0 flex-1 @md:w-38 @md:flex-none",
	action: "min-w-0 basis-full pl-5 @md:basis-0 @md:flex-1 @md:pl-0",
	// Shares the row's spare width with the action, so neither starves the other when it appears.
	resource: "hidden min-w-0 @3xl:block @3xl:basis-0 @3xl:flex-1",
	source: "hidden w-24 shrink-0 @2xl:block",
	outcome: "hidden w-16 shrink-0 @md:block",
}

const initialsOf = (label: string) => (Str.startsWith("user_")(label) ? "?" : initialsFrom(label))

const abbreviateId = (id: string): string =>
	Option.match(
		Option.filter(Str.indexOf("_")(id), (prefixEnd) => id.length > prefixEnd + 10),
		{
			onNone: () => id,
			onSome: (prefixEnd) => `${Str.slice(0, prefixEnd + 1)(id)}…${Str.slice(-5)(id)}`,
		},
	)

/** The name frozen on the entry, else the member's current name, else a short id. */
const actorDisplayName = (members: ReadonlyArray<PersonOption>, entry: V2AuditLogEntry): string | null =>
	auditActorName(entry.actor_name, entry.actor_type) ??
	memberName(members, entry.actor_id) ??
	(entry.actor_id === null ? null : abbreviateId(entry.actor_id))

/**
 * A non-person actor in a row: its glyph alone, the size of a person's avatar. It names the actor
 * type (and says it on hover) unless the type is already the text beside it.
 */
const ActorMark = (h: H, actorType: AuditActorType, isNamedBeside: boolean) =>
	Badge(h, {
		variant: ACTOR_BADGES[actorType].variant,
		size: "sm",
		className: "size-4 min-w-4 shrink-0 px-0",
	})
		.attrs(
			isNamedBeside
				? { "aria-hidden": "true" }
				: {
						role: "img",
						"aria-label": ACTOR_BADGES[actorType].label,
						...tooltipTrigger(ACTOR_BADGES[actorType].label),
					},
		)
		.children(Icon(h, ACTOR_ICONS[actorType]))

const ActorCell = (h: H, members: ReadonlyArray<PersonOption>, entry: V2AuditLogEntry) => {
	const name = actorDisplayName(members, entry)
	const isNamed = entry.actor_name !== null || memberName(members, entry.actor_id) !== null
	return h.div.class(cn(COL.actor, hstackClass({ gap: "1.5" }))).children(
		entry.actor_type === "user"
			? AvatarFallback(
					h,
					{ className: "size-4 shrink-0" },
					Typography(h, { size: "4xs" }).children(initialsOf(name ?? "")),
				)
			: ActorMark(h, entry.actor_type, name === null),
		name === null
			? entry.actor_type === "user"
				? null
				: Typography(h, { size: "xs", truncate: true }).children(ACTOR_BADGES[entry.actor_type].label)
			: TruncatedText(
					h,
					{
						text:
							isNamed && entry.actor_id !== null
								? `${name} (${entry.actor_id})`
								: (entry.actor_id ?? name),
						className: cn("text-xs", !isNamed && "text-muted-foreground"),
					},
					[name],
				),
	)
}

/** A read, tool call, SQL run or API request that went through: background next to a change. */
const isQuietAccess = (entry: V2AuditLogEntry): boolean =>
	entry.outcome === "allowed" && isAuditAccessAction(entry.action)

const ActionLabel = (h: H, action: string, isQuiet: boolean): ReadonlyArray<Content> => {
	const label = auditActionLabel(action)
	if (label === null) return [TruncatedText(h, { mono: true, text: action, className: "text-xs" })]
	return [
		TruncatedText(h, {
			text: label,
			className: typographyClass({ size: "xs", tone: isQuiet ? "muted" : "foreground" }),
		}),
		TruncatedText(h, {
			mono: true,
			text: action,
			className: typographyClass({ size: "3xs", tone: "muted" }),
		}),
	]
}

/** A membership change acts on a person: name them rather than showing their id. */
const withMemberName = (
	members: ReadonlyArray<PersonOption>,
	entry: V2AuditLogEntry,
	display: ReturnType<typeof auditResourceDisplay>,
): ReturnType<typeof auditResourceDisplay> => {
	const name = memberName(members, entry.affected_user)
	return display === null || name === null || entry.resource_type !== "member"
		? display
		: { ...display, text: `${auditResourceLabel(entry.resource_type) ?? "Member"} · ${name}` }
}

const ResourceCell = (h: H, members: ReadonlyArray<PersonOption>, entry: V2AuditLogEntry) => {
	const display = withMemberName(members, entry, auditResourceDisplay(entry))
	if (display === null) return Typography(h, { size: "xs", tone: "muted" }).children(EMPTY_VALUE)
	if (display.link === null) return TruncatedText(h, { text: display.text, className: "text-xs" })
	return TextLink(h, {
		href: resourceHref(display.link),
		tone: "inherit",
		className:
			"relative z-10 block truncate underline decoration-muted-foreground/40 hover:decoration-foreground active:decoration-foreground",
	})
		.attr("title", display.text)
		.children(Typography(h, { size: "xs", tone: "foreground" }).children(display.text))
}

const AuditRow = (h: H, ctx: AuditCtx, entry: V2AuditLogEntry, isMixedView: boolean) => {
	const members = membersOf(ctx.queries)
	const isExpanded = ctx.model.expanded.includes(entry.id)
	const detailId = `audit-entry-${entry.id}`
	const isDenied = entry.outcome === "denied"
	const label = auditActionLabel(entry.action) ?? entry.action
	return h.div
		.class(isExpanded ? "bg-surface-faint" : undefined)
		.id(entryRowId(entry.id))
		.key(entry.id)
		.children(
			HStack(h, {
				align: "center",
				wrap: true,
				className: cn(
					"hover:bg-surface-sunken active:bg-surface-sunken relative w-full gap-x-3 gap-y-1 border-l-2 py-2.5 pr-4 pl-3.5 @md:flex-nowrap",
					// A refused attempt is the entry worth spotting while scrolling.
					isDenied ? "border-l-severity-error" : "border-l-transparent",
				),
			}).children(
				Pressable(h, {
					label: `${isExpanded ? "Hide" : "Show"} details: ${label}`,
					className:
						"focus-visible:ring-ring absolute inset-0 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset",
				})
					.attrs({ "aria-expanded": isExpanded ? "true" : "false", "aria-controls": detailId })
					.on("click", Msg.ToggledEntry({ id: entry.id })),
				h.span.class(cn(COL.time, typographyClass({ size: "xs", tone: "muted" }))).children(
					ExpandChevron(h, isExpanded),
					RelativeTime(h, {
						value: entry.occurred_at,
						nowMs: ctx.props.nowMs,
						timeZone: ctx.props.timeZone,
					}),
				),
				ActorCell(h, members, entry),
				h.div.class(cn(COL.action, hstackClass({ gap: "2", align: "start" }))).children(
					Icon(h, auditActionIcon(entry.action), {
						size: 14,
						className: cn(
							"mt-px shrink-0",
							isDenied ? "text-severity-error" : "text-foreground-subtle",
						),
					}),
					VStack(h, { shrink: true }).children(
						HStack(h, { gap: "1.5", shrink: true }).children(
							VStack(h, { shrink: true }).children(
								...ActionLabel(h, entry.action, isMixedView && isQuietAccess(entry)),
							),
							isDenied && h.span.class("@md:hidden").children(DeniedBadge(h)),
						),
						isDenied &&
							entry.denial_reason !== null &&
							TruncatedText(h, {
								text: entry.denial_reason,
								className: typographyClass({ size: "2xs", tone: "muted" }),
							}),
					),
				),
				h.div.class(COL.resource).children(ResourceCell(h, members, entry)),
				h.span.class(COL.source).children(
					HStack(h, { gap: "1.5", align: "center", as: "span" }).children(
						Icon(h, SOURCE_ICONS[entry.source], {
							size: 12,
							className: "text-foreground-subtle shrink-0",
						}),
						Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
							SOURCE_LABELS[entry.source],
						),
					),
				),
				h.span.class(COL.outcome).children(isDenied && DeniedBadge(h)),
			),
			isExpanded &&
				h.div
					.id(detailId)
					.children(AuditDetail(h, entry, members, ctx.props.timeZone, ctx.props.nowMs)),
		)
}

const HeaderRow = (h: H) =>
	h.div
		.class("hidden items-center gap-3 px-4 py-2 @md:flex")
		.attr("aria-hidden", "true")
		.children(
			Eyebrow(h, { variant: "mono", className: COL.time }, [h.span.class("w-3 shrink-0"), "Time"]),
			Eyebrow(h, { variant: "mono", className: COL.actor }, ["Actor"]),
			Eyebrow(h, { variant: "mono", className: COL.action }, ["Action"]),
			Eyebrow(h, { variant: "mono", className: COL.resource }, ["Resource"]),
			Eyebrow(h, { variant: "mono", className: COL.source }, ["Source"]),
			Eyebrow(h, { variant: "mono", className: COL.outcome }, ["Outcome"]),
		)

/** The rows with a heading wherever the day changes ("Today", "Yesterday", "Mon 2 Nov"). */
const WithDayHeadings = (
	h: H,
	ctx: AuditCtx,
	entries: ReadonlyArray<V2AuditLogEntry>,
	isMixedView: boolean,
) => {
	const { nowMs, timeZone } = ctx.props
	const clock = { nowMs, timeZone }
	const atMs = (entry: V2AuditLogEntry) => DateTime.toEpochMillis(DateTime.makeUnsafe(entry.occurred_at))
	return Arr.flatMap(entries, (entry, index): ReadonlyArray<Content> => {
		const day = dayKey(atMs(entry), timeZone)
		const previous = index === 0 ? undefined : entries[index - 1]
		const isNewDay = previous === undefined || dayKey(atMs(previous), timeZone) !== day
		return [
			...(isNewDay
				? [
						h.div
							.class("bg-surface-faint px-4 py-1.5")
							.attrs({ role: "heading", "aria-level": "3" })
							.key(`day-${day}`)
							.children(DayEyebrow(h, atMs(entry), clock)),
					]
				: []),
			AuditRow(h, ctx, entry, isMixedView),
		]
	})
}

const ListBody = (
	h: H,
	ctx: AuditCtx,
	view: AuditListView | null,
	isFiltered: boolean,
	isMixedView: boolean,
) => {
	const failure = failureOf(ctx.queries.entries)
	if (view === null && failure !== null)
		return ErrorState(h, {
			failure,
			title: "Couldn't load the audit log",
			onRetry: Msg.ClickedRetry(),
			className: "border-0",
		})
	if (view === null)
		return SkeletonList(h, { rows: 3, rowClassName: "h-[44px]", gap: "2", className: "p-4" })
	if (view.entries.length === 0 && isFiltered)
		return FilteredEmpty(h, {
			noun: "entries",
			description: "",
			onClear: Msg.ClickedClearFilters(),
			className: "py-8",
		})
	if (view.entries.length === 0)
		return Empty(h, "py-8").children(
			EmptyHeader(h).children(
				EmptyMedia(h, { variant: "icon" }).children(Icon(h, "HistoryIcon")),
				EmptyTitle(h).children("No audit log entries"),
				EmptyDescription(h).children(
					"Actions and data reads by users, API keys, and agents will appear here.",
				),
			),
		)
	return h.div
		.class("divide-border divide-y")
		.children(HeaderRow(h), ...WithDayHeadings(h, ctx, view.entries, isMixedView))
}

const KIND_DESCRIPTIONS = {
	changes: "Changes and refused attempts. Data reads are under Data access.",
	access: "Telemetry and replay reads, MCP tool calls, SQL and API requests.",
	all: "Every entry, changes and data access together.",
} as const

export const AUDIT_LOG_DESCRIPTION =
	"Every change, refused attempt and data read from the dashboard, API, MCP and chat. Select an entry for its full record."

export const auditLogTabView = (h: H, ctx: AuditCtx) => {
	const filters = parseAuditLogSearch(ctx.props.search)
	const kind = auditLogKindOf(filters)
	const entries = ctx.queries.entries
	const view = listOf(entries)
	const failure = failureOf(entries)
	const moreFailure = view?.moreFailure ?? null
	const isWaiting = isWaitingOf(entries)
	const chips = FilterChips(h, ctx, filters)
	// Muting reads only helps where they sit beside changes; in Data access every row is one.
	const isMixedView = kind === "all"
	const rowFailure = view === null ? null : (moreFailure ?? failure)
	return SettingsSection<Msg, unknown>(
		h,
		{ id: "audit-log-heading", title: "Audit log", isLead: true, framed: false },
		[
			VStack(h, { gap: "3", className: "@container" }).children(
				HStack(h, { gap: "3", wrap: true, align: "center", justify: "between" }).children(
					SegmentedSelect(h, {
						size: "sm",
						ariaLabel: "Show",
						value: kind,
						onChange: (value) => Msg.ClickedKind({ value }),
						options: withGlyphs(h, KIND_OPTIONS),
					}),
					TruncatedText(h, {
						text: KIND_DESCRIPTIONS[kind],
						tooltip: "overflow",
						className: cn(
							"hidden min-w-0 flex-1 @2xl:block",
							typographyClass({ size: "xs", tone: "muted" }),
						),
					}),
					RefreshButton(h, {
						label: "Reload",
						isPending: isWaiting,
						onRefresh: Msg.ClickedRefresh(),
					}),
				),
				HStack(h, { gap: "2", wrap: true, align: "center" }).children(...FilterRow(h, ctx, filters)),
				HStack(h, { gap: "3", wrap: true, align: "start", justify: "between" }).children(
					HStack(h, { gap: "3", wrap: true, className: "min-w-0 max-w-full" }).children(
						SegmentedSelect(h, {
							size: "sm",
							ariaLabel: "Actor type",
							// Five options outgrow a phone; the group scrolls instead of the page.
							className: "max-w-full overflow-x-auto",
							value: filters.actorType ?? "all",
							onChange: (value) => Msg.ClickedActorType({ value }),
							options: withGlyphs(h, ACTOR_FILTERS),
						}),
						SegmentedSelect(h, {
							size: "sm",
							ariaLabel: "Outcome",
							value: filters.outcome ?? "all",
							onChange: (value) => Msg.ClickedOutcome({ value }),
							options: withGlyphs(h, OUTCOME_FILTERS),
						}),
					),
					VStack(h, {
						gap: "1",
						className: "min-w-0 grow basis-full @lg:max-w-72 @lg:basis-56",
					}).children(...LookupField(h, ctx)),
				),
				chips.length > 0 && HStack(h, { gap: "1.5", wrap: true }).children(...chips),
			),
			Panel(h, {
				className: cn(
					"@container",
					// A failed first load reads like every other failure block: a dashed frame.
					view === null && failure !== null && "border-dashed",
					refreshingClass(isWaiting && view !== null),
				),
			})
				.attr("aria-busy", isWaiting ? "true" : "false")
				.children(ListBody(h, ctx, view, hasAuditLogFilters(filters), isMixedView)),
			...Arr.filter(
				[
					rowFailure === null
						? null
						: ErrorState(h, {
								variant: "row",
								failure: rowFailure,
								title:
									moreFailure === null
										? "Couldn't refresh the audit log"
										: "Couldn't load more entries",
								onRetry: Msg.ClickedRetry(),
							}),
					view === null || rowFailure !== null || !view.hasMore
						? null
						: ListFooter(h, {
								shown: view.entries.length,
								noun: "entries",
								hasMore: true,
								isLoading: isWaiting,
								align: "start",
								className: "justify-start p-0",
								onLoadMore: Msg.ClickedLoadMore(),
							}),
				],
				Predicate.isNotNullish,
			),
		],
	)
}
