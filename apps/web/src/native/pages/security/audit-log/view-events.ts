// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The audit log's events table (Effect UI): a row per event grouped by day, its detail opening in place. */
import type { AuditTrailEntry } from "@maple/domain/http"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	Table,
	TableBody,
	TableCell,
	TableGroupRow,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { TextLink } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { auditEntryHref } from "../../../../page/kit/audit-entry-link"
import { dayKey } from "../../../../page/kit/day-label"
import { categoryLabel, outcomeLabel, providerLabel } from "../../../../page/security/kit/audit-labels"
import { DayEyebrow, ExpandChevron, JsonBlock, prettyJson, RefusedBadge } from "../../../kit/AuditMarks"
import { RelativeTime } from "../../../kit/RelativeTime"
import { ProviderName } from "../AuditBrands"
import { ROOMY_COLUMN, WIDE_COLUMN } from "../sources"
import { actorDetail, actorText, actorTypeLabel, isMarked, targetText } from "./derive"
import { AuditLogMessage as Msg } from "./messages"
import type { Clock } from "./view-sources"

type H = Html.H<Msg>

const COLUMN_COUNT = 6

// On a phone the two text columns share the width left of the time, so neither scrolls away.
const NARROW_ACTOR = "max-w-32 sm:max-w-56"
const NARROW_ACTION = "max-w-36 sm:max-w-64"

const outcomeMark = (h: H, event: AuditTrailEntry): ReadonlyArray<View.Content<Msg>> =>
	isMarked(event) ? [RefusedBadge(h, outcomeLabel(event.outcome))] : []

const detailField = (h: H, label: string, value: string | null, mono = false) =>
	value === null ? [] : [KeyValue(h, { label, wrap: true, mono }, [value])]

/** A Maple event is an entry of the Settings audit log too: its id opens it there, diff and all. */
const eventIdValue = (h: H, event: AuditTrailEntry): View.Content<Msg> | string =>
	event.provider === "maple"
		? TextLink(h, {
				className: "underline",
				href: auditEntryHref(event.occurredAt, event.providerEventId),
			}).children(event.providerEventId)
		: event.providerEventId

/** Everything recorded about one event, under its row: nothing the row cut off is lost. */
const EventDetail = (h: H, event: AuditTrailEntry, clock: Clock) => {
	const at = (value: number) => Timestamp(h, { value, ...clock, withYear: true, className: "tabular-nums" })
	return VStack(h, { gap: "3", className: "px-4 py-3" }).children(
		KeyValueList(h, { layout: "grid" }).children(
			KeyValue(h, { label: "Action", wrap: true, mono: true }, [event.action]),
			KeyValue(h, { label: "Category", wrap: true }, [categoryLabel(event.category)]),
			KeyValue(h, { label: "Outcome", wrap: true }, [outcomeLabel(event.outcome)]),
			...detailField(h, "Reason", event.outcomeReason),
			...detailField(h, "Actor", event.actor.name),
			KeyValue(h, { label: "Actor type", wrap: true }, [actorTypeLabel(event.actor.type)]),
			...detailField(h, "Actor id", event.actor.id, true),
			...detailField(h, "Actor email", event.actor.email),
			...detailField(h, "Target", event.target.name),
			...detailField(h, "Target type", event.target.type, true),
			...detailField(h, "Target id", event.target.id, true),
			...detailField(h, "IP address", event.originIp, true),
			...detailField(h, "Country", event.originCountry),
			...detailField(h, "User agent", event.userAgent, true),
			KeyValue(h, { label: "Platform", wrap: true }, [ProviderName(h, event.provider)]),
			...detailField(h, "Account", event.account, true),
			KeyValue(h, { label: "Occurred", wrap: true }, [at(event.occurredAt)]),
			KeyValue(h, { label: "Recorded", wrap: true }, [at(event.ingestedAt)]),
			KeyValue(h, { label: "Event id", wrap: true, mono: true }, [eventIdValue(h, event)]),
		),
		...(event.raw === null
			? []
			: [
					VStack(h, { gap: "1.5" }).children(
						Eyebrow(h, { variant: "mono" }, ["Payload"]),
						JsonBlock(h, prettyJson(event.raw)),
					),
				]),
	)
}

const ActionCell = (h: H, event: AuditTrailEntry) => {
	const small = typographyClass({ size: "2xs", tone: "muted" })
	return TableCell(h, NARROW_ACTION).children(
		VStack(h, { shrink: true }).children(
			TruncatedText(h, {
				text: event.action,
				mono: true,
				tooltip: "overflow",
				className: typographyClass({ size: "xs" }),
			}),
			HStack(h, { gap: "1.5", align: "center", wrap: true }).children(
				// A phone has no Platform column: another platform's name leads the line.
				...(event.provider === "maple"
					? []
					: [
							h.span
								.class("sm:hidden")
								.children(
									Typography(h, { size: "2xs", tone: "muted" }).children(
										providerLabel(event.provider),
									),
								),
						]),
				Typography(h, { size: "2xs", tone: "muted" }).children(categoryLabel(event.category)),
				// A phone has no Outcome column: the mark still shows, under its action.
				...Arr.map(outcomeMark(h, event), (mark) => h.span.class("sm:hidden").children(mark)),
			),
			...(event.outcomeReason === null
				? []
				: [TruncatedText(h, { text: event.outcomeReason, tooltip: "overflow", className: small })]),
		),
	)
}

const eventRows = (
	h: H,
	event: AuditTrailEntry,
	isExpanded: boolean,
	clock: Clock,
): ReadonlyArray<View.Content<Msg>> => {
	const detailId = `audit-event-${event.id}`
	const actor = actorDetail(event)
	const target = targetText(event)
	const small = typographyClass({ size: "2xs", tone: "muted" })
	const row = TableRow(h, isExpanded ? "bg-surface-faint" : undefined)
		.key(event.id)
		.children(
			TableCell(h, "p-0").children(
				// The whole cell, so a thumb has more than a line of text to hit. Its label replaces
				// its content for a screen reader, so it says when as well as what.
				Pressable(h, {
					label: `${isExpanded ? "Hide" : "Show"} details: ${event.action}, ${formatTimestampInTimezone(event.occurredAt, { timeZone: clock.timeZone, withYear: true })}`,
					className:
						"focus-visible:ring-ring flex min-h-10 w-full items-center gap-1.5 px-2.5 focus-visible:ring-1 focus-visible:outline-none focus-visible:ring-inset",
				})
					.attrs({ "aria-expanded": isExpanded ? "true" : "false", "aria-controls": detailId })
					.on("click", Msg.ToggledEvent({ id: event.id }))
					.children(
						ExpandChevron(h, isExpanded),
						RelativeTime(h, { value: event.occurredAt, ...clock, variant: "short" }),
					),
			),
			TableCell(h, WIDE_COLUMN).children(ProviderName(h, event.provider)),
			TableCell(h, NARROW_ACTOR).children(
				VStack(h, { shrink: true }).children(
					TruncatedText(h, { text: actorText(event), tooltip: "overflow" }),
					...(actor === null
						? []
						: [TruncatedText(h, { text: actor, tooltip: "overflow", className: small })]),
				),
			),
			ActionCell(h, event),
			TableCell(h, `max-w-64 ${ROOMY_COLUMN}`).children(
				...(target === null
					? []
					: [
							TruncatedText(h, {
								text: target,
								mono: true,
								tooltip: "overflow",
								className: typographyClass({ size: "xs", tone: "muted" }),
							}),
						]),
			),
			TableCell(h, WIDE_COLUMN).children(...outcomeMark(h, event)),
		)
	return isExpanded
		? [
				row,
				TableRow(h, "bg-surface-faint hover:bg-surface-faint active:bg-surface-faint")
					.key(`${event.id}:detail`)
					.id(detailId)
					.children(
						TableCell(h, "p-0 whitespace-normal")
							.attr("colspan", String(COLUMN_COUNT))
							.children(EventDetail(h, event, clock)),
					),
			]
		: [row]
}

/** The rows with a heading wherever the day changes ("Today", "Yesterday", "Mon 2 Nov"). */
const rowsByDay = (
	h: H,
	events: ReadonlyArray<AuditTrailEntry>,
	expanded: ReadonlyArray<string>,
	clock: Clock,
): ReadonlyArray<View.Content<Msg>> =>
	Arr.flatMap(events, (event, index) => {
		const day = dayKey(event.occurredAt, clock.timeZone)
		const previous = events[index - 1]
		const isNewDay = previous === undefined || dayKey(previous.occurredAt, clock.timeZone) !== day
		return [
			...(isNewDay
				? [
						TableGroupRow(h, { colSpan: COLUMN_COUNT, key: `day-${day}` }, [
							DayEyebrow(h, event.occurredAt, clock),
						]),
					]
				: []),
			...eventRows(h, event, Arr.contains(expanded, event.id), clock),
		]
	})

export const EventsTable = (
	h: H,
	events: ReadonlyArray<AuditTrailEntry>,
	expanded: ReadonlyArray<string>,
	clock: Clock,
) =>
	Table(h, { ariaLabel: "Audit events" }).children(
		TableHeader(h).children(
			TableRow(h).children(
				TableHead(h, ["Time"], "w-24"),
				TableHead(h, ["Platform"], WIDE_COLUMN),
				TableHead(h, ["Actor"]),
				TableHead(h, ["Action"]),
				// Beside the rail a laptop has no room for it; the detail and the wide screen do.
				TableHead(h, ["Target"], ROOMY_COLUMN),
				TableHead(h, ["Outcome"], `w-28 ${WIDE_COLUMN}`),
			),
		),
		TableBody(h).children(...rowsByDay(h, events, expanded, clock)),
	)
