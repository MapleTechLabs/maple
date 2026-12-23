/** The run's coverage ledger, its gaps and the event log (Effect UI), as `page/security/run/view-panels`. */
import { countLabel } from "@maple/ui/lib/format"
import type { SecurityAuditEvent, SecurityAuditRunDetail, SecurityAuditUnit } from "@maple/domain/http"
import type {
	SecurityAuditEventsResponse as EventsResponse,
	SecurityAuditUnitsResponse as UnitsResponse,
} from "@maple/domain/http"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { FilterChip } from "@maple/views/kit/FilterChip"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList, Strip } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { stripClass } from "@maple/views/kit/rule.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { AsyncResult as AR } from "effect/reactivity"
import { formatClock, formatUsd, gateOf, isLive } from "../kit/format"
import { eventLineOf, unitContext, unitName, unresolvedText } from "../kit/outcome"
import { GateState } from "../kit/CodeParts"
import { PlaceholderRows } from "../Parts"
import { WIDE_COLUMN } from "../sources"
import {
	countOf,
	filteredEvents,
	filteredUnits,
	gapCount,
	gapUnits,
	UNIT_FILTERS,
	UNIT_LABEL,
	UNIT_TONE,
} from "./derive"
import { EVENTS_PAGE, type EventFilter, RunMessage as Msg, type RunModel, type UnitFilter } from "./messages"

type H = Html.H<Msg>
type Slot<A> = AsyncResult.AsyncResult<A, LoadFailure>
type SecurityAuditUnitsResponse = typeof UnitsResponse.Type
type SecurityAuditEventsResponse = typeof EventsResponse.Type

const UnitBadge = (h: H, status: SecurityAuditUnit["status"]) => {
	const tone = UNIT_TONE[status]
	return Badge(h, { variant: tone === "neutral" ? "muted" : tone }).children(UNIT_LABEL[status])
}

const resultText = (unit: SecurityAuditUnit): string => {
	if (unit.unresolved[0] !== undefined) return unresolvedText(unit.unresolved[0])
	if (unit.status === "candidate" || unit.resultFingerprints.length > 0)
		return `${unit.resultFingerprints.length} ${unit.resultFingerprints.length === 1 ? "candidate" : "candidates"}`
	if (unit.status === "in_progress") return unit.agentId === null ? "assigned" : "agent running"
	if (unit.status === "covered") return "nothing reported"
	return ""
}

const UnitRow = (h: H, unit: SecurityAuditUnit) =>
	TableRow(h)
		.key(unit.coverageId)
		.children(
			TableCell(h, "w-full max-w-0").children(
				VStack(h, { shrink: true, as: "span" })
					.attr(
						"title",
						Arr.join(
							Arr.filter(
								[unit.coverageId, unit.surface, unit.boundary, unit.agentId],
								(part) => part !== null,
							),
							"\n",
						),
					)
					.children(
						h.span
							.class(
								cn(
									typographyClass({ size: "sm", truncate: true }),
									unit.stale && typographyClass({ size: "xs", mono: true }),
								),
							)
							.children(unitName(unit)),
						...(unit.stale || unitContext(unit) === ""
							? []
							: [
									Typography(h, { size: "xs", tone: "muted", truncate: true }).children(
										unitContext(unit),
									),
								]),
						// Phones drop the results column, so the result rides under the unit.
						h.span
							.class("truncate text-xs text-muted-foreground sm:hidden")
							.children(resultText(unit)),
					),
			),
			TableCell(h).children(UnitBadge(h, unit.status)),
			TableCell(
				h,
				cn(typographyClass({ numeric: true, className: "text-right" }), WIDE_COLUMN),
			).children(unit.wave > 0 ? String(unit.wave) : ""),
			TableCell(
				h,
				cn(typographyClass({ size: "xs", tone: "muted", className: "text-right" }), WIDE_COLUMN),
			).children(
				h.span
					.attrs({ class: "block max-w-40 truncate", title: resultText(unit) })
					.children(resultText(unit)),
			),
		)

/** A panel's read that failed: its gate, or the error with a retry. */
const PanelFailure = (h: H, failure: LoadFailure, title: string) => {
	const gate = gateOf(failure)
	return gate === null
		? ErrorState(h, { failure, title, variant: "inline", onRetry: Msg.ClickedRetry() })
		: GateState(h, gate, "m-4")
}

const UnitsBody = (
	h: H,
	units: Slot<SecurityAuditUnitsResponse>,
	rows: (units: ReadonlyArray<SecurityAuditUnit>) => ReadonlyArray<SecurityAuditUnit>,
) =>
	AR.matchWithError(units, {
		onInitial: () => PlaceholderRows(h, 6),
		onError: (failure) => PanelFailure(h, failure, "Couldn't load the coverage ledger"),
		onDefect: (defect) => PanelFailure(h, toLoadFailure(defect), "Couldn't load the coverage ledger"),
		onSuccess: ({ value }) => {
			const shown = rows(value.units)
			return shown.length === 0
				? EmptyMessage(h).children("No units in this status")
				: Table(h, { variant: "bare", ariaLabel: "Coverage units" }).children(
						TableHeader(h).children(
							TableRow(h).children(
								TableHead(h, ["Unit"]),
								TableHead(h, ["Status"]),
								TableHead(h, ["Wave"], cn("text-right", WIDE_COLUMN)),
								TableHead(h, ["Results"], cn("text-right", WIDE_COLUMN)),
							),
						),
						TableBody(h).children(...Arr.map(shown, (unit) => UnitRow(h, unit))),
					)
		},
	})

const UnitChip = (h: H, model: RunModel, run: SecurityAuditRunDetail, filter: UnitFilter) =>
	FilterChip(
		h,
		{
			isPressed: model.unitFilter === filter,
			onClick: Msg.PickedUnitFilter({ filter }),
			size: "sm",
			hasDot: filter !== "all",
			tone: filter === "all" ? "neutral" : UNIT_TONE[filter],
			count: String(filter === "all" ? run.unitTotal : countOf(run, filter)),
		},
		[filter === "all" ? "All" : UNIT_LABEL[filter]],
	).key(filter)

const LedgerToggle = (h: H, label: string) =>
	Strip(h, { kind: "foot" }).children(
		TextLinkButton(h, { tone: "muted", size: "xs", className: "underline" })
			.on("click", Msg.ToggledLedger())
			.children(label),
	)

export const LedgerPanel = (
	h: H,
	model: RunModel,
	run: SecurityAuditRunDetail,
	units: Slot<SecurityAuditUnitsResponse>,
) =>
	Panel(h, { className: "min-w-0 overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Coverage ledger",
			action: Typography(h, { size: "xs", tone: "muted" }).children(`${run.unitTotal} units`),
		}),
		HStack(h, { gap: "1.5", align: "stretch", wrap: true, className: stripClass("header") }).children(
			...Arr.map(
				Arr.filter(UNIT_FILTERS, (filter) => filter === "all" || countOf(run, filter) > 0),
				(filter) => UnitChip(h, model, run, filter),
			),
		),
		UnitsBody(h, units, (rows) => filteredUnits(rows, model.unitFilter)),
		...(model.isLedgerOpen ? [LedgerToggle(h, "Show only the gaps")] : []),
	)

/** Every gap status, as `gapCount` adds them up, so the header and the cells agree. */
const GAP_SUMMARY = [
	{ statuses: ["deferred"], label: "deferred, not reached" },
	{ statuses: ["blocked"], label: "blocked, missing context" },
	{ statuses: ["planned", "in_progress"], label: "planned or unfinished, not closed" },
] as const

export const GapsPanel = (h: H, run: SecurityAuditRunDetail, units: Slot<SecurityAuditUnitsResponse>) =>
	Panel(h, { className: "min-w-0 overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Gaps",
			action: Typography(h, { size: "xs", tone: "muted" }).children(
				`${countLabel(gapCount(run), "unit")} not covered`,
			),
		}),
		h.div.class("grid grid-cols-3 divide-x border-b").children(
			...Arr.map(GAP_SUMMARY, (entry) =>
				VStack(h, { gap: "0.5", className: "px-4 py-3" })
					.key(entry.label)
					.children(
						Typography(h, { size: "lg", numeric: true }).children(
							String(
								Arr.reduce(entry.statuses, 0, (sum, status) =>
									Num.sum(sum, countOf(run, status)),
								),
							),
						),
						Typography(h, { size: "xs", tone: "muted" }).children(entry.label),
					),
			),
		),
		UnitsBody(h, units, (rows) => gapUnits(rows).slice(0, 5)),
		LedgerToggle(
			h,
			`Show ${gapCount(run) === 1 ? "the gap" : `all ${gapCount(run)} gaps`} and the full ledger`,
		),
	)

const EventRow = (h: H, event: SecurityAuditEvent, timeZone: string, nowMs: number) => {
	const line = eventLineOf(event)
	return h.li
		.key(event.id)
		.class("grid grid-cols-[4.5rem_1fr_auto] gap-3 px-4 py-3 text-xs")
		.children(
			Timestamp(h, {
				value: event.at,
				timeZone,
				nowMs,
				label: formatClock(event.at, timeZone),
				className: typographyClass({ tone: "muted", mono: true }),
			}),
			VStack(h, { gap: "0.5", shrink: true, as: "span" }).children(
				Typography(h, {
					size: "sm",
					className: "break-words",
					tone: line.isProblem ? "warning" : undefined,
				}).children(line.sentence),
				...(line.meta === null || line.meta === ""
					? []
					: [Typography(h, { tone: "muted", mono: true }).children(line.meta)]),
			),
			Typography(h, { tone: "muted", numeric: true }).children(
				event.costUsd === null ? "" : formatUsd(event.costUsd),
			),
		)
}

const EVENT_FILTER_LABEL = { all: "All", problems: "Problems", leads: "Leads" } satisfies Record<
	EventFilter,
	string
>

const EVENT_FILTERS: ReadonlyArray<EventFilter> = ["all", "problems", "leads"]

const EventChips = (h: H, model: RunModel, events: ReadonlyArray<SecurityAuditEvent>) =>
	HStack(h, { gap: "1.5", align: "stretch", wrap: true, className: stripClass("header") }).children(
		...Arr.map(EVENT_FILTERS, (filter) =>
			FilterChip(
				h,
				{
					isPressed: model.eventFilter === filter,
					onClick: Msg.PickedEventFilter({ filter }),
					size: "sm",
					hasDot: filter !== "all",
					tone: filter === "problems" ? "warn" : filter === "leads" ? "done" : "neutral",
					count: String(filteredEvents(events, filter).length),
				},
				[EVENT_FILTER_LABEL[filter]],
			).key(filter),
		),
	)

export const EventsPanel = (
	h: H,
	model: RunModel,
	page: Slot<SecurityAuditEventsResponse>,
	run: SecurityAuditRunDetail,
	timeZone: string,
) => {
	const events = model.eventLog
	return Panel(h, { className: "min-w-0 overflow-hidden" }).children(
		PanelHeader(h, {
			title: "Events",
			action: Typography(h, { size: "xs", tone: "muted" }).children(
				isLive(run) ? "Newest first · refreshes every 5 s" : "Newest first",
			),
		}),
		AR.matchWithError(page, {
			onInitial: () => PlaceholderRows(h, 6),
			onError: (failure) => PanelFailure(h, failure, "Couldn't load events"),
			onDefect: (defect) => PanelFailure(h, toLoadFailure(defect), "Couldn't load events"),
			onSuccess: () => {
				const shown = filteredEvents(events, model.eventFilter)
				return h.div.children(
					...(events.length === 0 ? [] : [EventChips(h, model, events)]),
					shown.length === 0
						? EmptyMessage(h).children(
								events.length === 0
									? "No events yet"
									: model.eventFilter === "problems"
										? "No problems in the events read so far"
										: "No events about leads read so far",
							)
						: DividedList(h, { as: "ol", bordered: false }).children(
								...Arr.map(shown, (event) => EventRow(h, event, timeZone, model.nowMs)),
							),
				)
			},
		}),
		...(AR.isSuccess(page) && model.hasMoreOlder && events.length >= EVENTS_PAGE
			? [
					Strip(h, { kind: "foot" }).children(
						TextLinkButton(h, {
							tone: "muted",
							size: "xs",
							className: "underline",
							isDisabled: model.isLoadingOlder,
						})
							.on("click", Msg.ClickedLoadOlder())
							.children(model.isLoadingOlder ? "Loading older events…" : "Load older events"),
					),
				]
			: []),
	)
}
