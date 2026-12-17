// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { JSON_TOKEN_COLOR, parseErrorBody, splitErrorText, tokenizeJson } from "@maple/ui/lib/error-body"
import {
	hasRedaction,
	REDACTED_KEYS_ATTRIBUTE,
	removedKeysOf,
	wholeRedaction,
} from "@maple/domain/attribute-redaction"
import { formatErrorPrompt } from "@maple/ui/lib/error-prompt"
import { splitGenAiAttributes, type GenAiGroup } from "@maple/ui/lib/gen-ai"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option, Record as Rec, String as Str } from "effect"
import { capForDisplay, prettyJson, tryParseJson } from "../../lib/display-text"
import { describeSpanEvent, formatEventOffset } from "../../traces/span-events"
import type { AttributeScope } from "../../traces/span-panel/message"
import type { CopyState, CopyStatus } from "../../traces/span-panel/model"
import type {
	LinkingSpanData,
	SpanEventData,
	SpanLinkData,
	SpanLinkedFrom,
	SpanScopeData,
} from "../../traces/trace-source"
import type { IconName } from "../icon.helpers"
import { AttributeFilterAction } from "../attributes/AttributeRow"
import { CollapsibleTrigger, CollapsibleView } from "../Collapsible"
import { CopyButtonView } from "../CopyButton"
import { Eyebrow } from "../Eyebrow"
import { Heading } from "../Heading"
import { Icon } from "../Icon"
import { KeyValue, KeyValueList } from "../KeyValue"
import { TruncationNote } from "../logs/LogMessage"
import { Pressable } from "../Pressable"
import { ServiceLabel } from "../ServiceLabel"
import { RedactedChip, RedactedText, RemovedChip } from "../RedactedValue"
import { HStack } from "../Stack"
import { styleText } from "../style-text"
import { TextLinkButton } from "../TextLink"
import { Timestamp } from "../Timestamp"
import { Typography } from "../Typography"
import { DividedList } from "../Rule"

// The span panel's copyable values, attributes, events, links, scope and error block (Effect UI), as
// `../../traces/span-panel/{copy,attributes,events,error-section}`. They read the copy statuses
// and open disclosures from `SpanPanelViewState` and send through `SpanPanelViewEvents`, so the
// span panel and any other holder of that state (the agent session's span popover) draw them.

/** What the parts read: copy status by target id, open disclosures and the error's expansion. */
export type SpanPanelViewState = Readonly<{
	copies: Readonly<Record<string, CopyState>>
	openIds: ReadonlyArray<string>
	isErrorExpanded: boolean
}>

export type SpanPanelViewEvents<M> = Readonly<{
	clickedCopy: (id: string, text: string) => M
	toggledCollapsible: (id: string) => M
	toggledErrorExpanded: M
	clickedAttributeFilter: (scope: AttributeScope, key: string, value: string, isExclude: boolean) => M
}>

export const statusOf = (state: SpanPanelViewState, id: string): CopyStatus =>
	state.copies[id]?.status ?? "idle"

export type SpanCopyButtonOptions = Readonly<{
	/** Copy target id: the key its status is kept under. */
	id: string
	value: string
	label: string
	iconSize?: number | undefined
	idleIcon?: IconName | undefined
	className?: string | undefined
	/** `tooltip`: the Base UI tooltip trigger id; the popup is not ported. */
	tooltipId?: string | undefined
}>

/** A ghost icon-xs copy button whose click copies `value`. */
export const SpanCopyButton = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	options: SpanCopyButtonOptions,
) =>
	CopyButtonView(h, {
		status: statusOf(state, options.id),
		label: options.label,
		iconSize: options.iconSize ?? 14,
		idleIcon: options.idleIcon,
		className: options.className,
		slot: options.tooltipId === undefined ? undefined : "tooltip-trigger",
	})
		.attrs({
			"data-base-ui-tooltip-trigger": options.tooltipId === undefined ? undefined : "",
			id: options.tooltipId,
		})
		.on("click", events.clickedCopy(options.id, options.value))

/** Inline text that copies itself on click. */
export const CopyableValue = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	options: Readonly<{
		id: string
		value: string
		label?: string | undefined
		className?: string | undefined
	}>,
	children?: View.Children<M, never>,
) => {
	const status = statusOf(state, options.id)
	return Pressable(h, {
		label: `Copy ${options.label ?? "value"}`,
		className: cn(
			"-mx-0.5 cursor-pointer rounded-sm px-0.5 text-left",
			status === "idle" && "hover:bg-surface-sunken active:bg-surface-sunken",
			status === "copied" && "bg-severity-info-a3",
			status === "error" && "bg-severity-error-a3",
			options.className,
		),
	})
		.attr("title", "Click to copy")
		.on("click", events.clickedCopy(options.id, options.value))
		.children(children ?? [options.value])
}

/** Selectable text with a trailing copy button for the whole value. */
export const SelectableValue = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	options: Readonly<{
		id: string
		value: string
		label?: string | undefined
		className?: string | undefined
		textClassName?: string | undefined
	}>,
	children?: View.Children<M, never>,
) =>
	h.span.class(cn("group/sel", options.className)).children(
		h.span.class(cn("select-text", options.textClassName)).children(children ?? [options.value]),
		SpanCopyButton(h, state, events, {
			id: options.id,
			value: options.value,
			label: options.label ?? "value",
			iconSize: 10,
			className:
				"-my-1 ml-1 size-5 shrink-0 align-middle opacity-0 transition-opacity group-hover/sel:opacity-100 group-hover/attr:opacity-100 focus-visible:opacity-100 pointer-coarse:opacity-100 sm:size-5",
		}),
	)

type Entries = ReadonlyArray<readonly [string, string]>

const FULL_SHA = /^[0-9a-f]{40}$/i

/** A commit SHA value: the hover-card trigger, without the card. */
const CommitShaValue = <M>(h: Html.H<M>, events: SpanPanelViewEvents<M>, id: string, value: string) => {
	const className = cn(
		"cursor-pointer",
		"-mx-0.5 cursor-pointer break-all rounded-sm px-0.5 hover:bg-surface-sunken active:bg-surface-sunken",
	)
	return Pressable(h, { className })
		.attr("data-slot", FULL_SHA.test(value) ? "hover-card-trigger" : "pressable")
		.on("click", events.clickedCopy(id, value))
		.children(value)
}

const JsonValue = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	id: string,
	value: string,
) => {
	const isOpen = state.openIds.includes(id)
	// Re-indented only once opened: a collapsed row shows an 80-character preview.
	const formatted = isOpen ? Option.getOrElse(prettyJson(value), () => value) : ""
	const { shown, omitted } = capForDisplay(formatted)
	return h.div.class("min-w-0").children(
		Pressable(h, {
			className:
				"flex items-start gap-1 w-full text-left font-mono text-xs break-all cursor-pointer hover:bg-surface-sunken active:bg-surface-sunken rounded-sm px-0.5 -mx-0.5",
		})
			.attr("title", isOpen ? "Collapse" : "Expand JSON")
			.on("click", events.toggledCollapsible(id))
			.children(
				Icon(h, "ChevronRightIcon", {
					size: 12,
					// The icon kit trims its class as `cn` does.
					className: cn("shrink-0 mt-0.5 transition-transform", isOpen && "rotate-90"),
				}),
				isOpen
					? Typography(h, { tone: "muted" }).children("JSON")
					: h.span.children(value.length > 80 ? Str.slice(0, 80)(value) + "…" : value),
			),
		isOpen &&
			h.div
				.class("group/json relative mt-1 overflow-hidden rounded-md border bg-surface-sunken")
				.children(
					h.div
						.class("max-h-64 overflow-auto p-2")
						.children(
							omitted !== 0 && TruncationNote(h, shown.length, formatted.length),
							h.pre.class("text-xs leading-relaxed").children(h.code.children(shown)),
						),
					SpanCopyButton(h, state, events, {
						id: `${id}:json`,
						value,
						label: "JSON",
						iconSize: 10,
						tooltipId: `${id}:json-tooltip`,
						className:
							"absolute top-1 right-1 border-border-subtle bg-surface-float opacity-0 backdrop-blur-sm transition-opacity focus-visible:opacity-100 group-hover/json:opacity-100 pointer-coarse:opacity-100",
					}),
				),
	)
}

type RowInput = Readonly<{
	scope: AttributeScope
	attrKey: string
	value: string
	displayKey?: string | undefined
	displayValue?: string | undefined
	plainKey?: boolean | undefined
	/** The page can filter by attribute: the row grows its Filter and Exclude verbs. */
	isFilterable: boolean
}>

/** Copyable key, selectable value (or JSON / commit SHA) and the filter verbs. */
const AttributeRowView = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	row: RowInput,
) => {
	const id = `attr:${row.scope}:${row.attrKey}`
	const shown = row.displayValue ?? row.value
	const parsed =
		row.displayValue !== undefined && row.displayValue !== row.value
			? Option.none()
			: tryParseJson(row.value)
	// A hidden value is a chip, never text to filter by; a URL keeps its visible parts.
	const hidden = wholeRedaction(row.value)
	const valueNode = Option.match(parsed, {
		onSome: () => JsonValue(h, state, events, `json:${id}`, row.value),
		onNone: () =>
			Option.isSome(hidden)
				? RedactedChip(h, hidden.value.kind)
				: row.attrKey === "vcs.ref.head.revision" && !hasRedaction(row.value)
					? CommitShaValue(h, events, `sha:${id}`, row.value)
					: SelectableValue(
							h,
							state,
							events,
							{
								id: `sel:${id}`,
								value: row.value,
								label: row.attrKey,
								textClassName:
									row.value.length > 400 ? "block max-h-48 overflow-y-auto" : undefined,
							},
							shown === ""
								? [Typography(h, { tone: "muted" }).children('""')]
								: hasRedaction(shown)
									? RedactedText(h, shown)
									: [shown],
						),
	})
	return h.div
		.class(
			"group/attr grid grid-cols-[minmax(7rem,38%)_1fr] items-start gap-x-3 px-2 py-1 hover:bg-surface-sunken active:bg-surface-sunken",
		)
		.children(
			CopyableValue(
				h,
				state,
				events,
				{
					id: `key:${id}`,
					value: row.attrKey,
					label: "attribute key",
					className: cn(
						"text-2xs leading-relaxed text-muted-foreground break-words",
						row.plainKey !== true && "font-mono",
					),
				},
				[row.displayKey ?? row.attrKey],
			),
			Typography(h, {
				size: "2xs",
				tone: "foreground",
				mono: true,
				as: "div",
				className: "min-w-0 leading-relaxed break-all",
			}).children(
				valueNode,
				Option.isNone(parsed) &&
					Option.isNone(hidden) &&
					row.isFilterable &&
					HStack(h, {
						gap: "1",
						align: "center",
						inline: true,
						as: "span",
						className:
							"ml-2 align-middle opacity-0 transition-opacity group-hover/attr:opacity-100 group-focus-within/attr:opacity-100 pointer-coarse:opacity-100",
					}).children(
						AttributeFilterAction(h, {
							label: `Filter by ${row.attrKey} = ${row.value}`,
							text: "Filter",
						}).on(
							"click",
							events.clickedAttributeFilter(row.scope, row.attrKey, row.value, false),
						),
						AttributeFilterAction(h, {
							label: `Exclude ${row.attrKey} = ${row.value}`,
							text: "Exclude",
						}).on(
							"click",
							events.clickedAttributeFilter(row.scope, row.attrKey, row.value, true),
						),
					),
			),
		)
}

const TableTitle = <M>(h: Html.H<M>, title: string) =>
	Heading(h, { level: 4, variant: "label" }).children(title)

/** An attribute only its key reached Maple with (`maple.redacted.keys`). */
const RemovedAttributeRow = <M>(h: Html.H<M>, attrKey: string) =>
	h.div.class("grid grid-cols-[minmax(7rem,38%)_1fr] items-start gap-x-3 px-2 py-1").children(
		Typography(h, {
			size: "2xs",
			tone: "muted",
			mono: true,
			className: "leading-relaxed break-words",
		}).children(attrKey),
		h.div.class("min-w-0 text-2xs leading-relaxed").children(RemovedChip(h)),
	)

/** The attributes table without search or namespace grouping (the span panel uses neither). */
const AttributesTable = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	scope: AttributeScope,
	entries: Entries,
	title: string,
	isFilterable: boolean,
	removed: ReadonlyArray<string> = [],
) =>
	entries.length === 0 && removed.length === 0
		? Typography(h, { size: "xs", tone: "muted", as: "div", className: "py-2" }).children(
				`No ${Str.toLowerCase(title)} available`,
			)
		: h.div.class("space-y-1.5").children(
				TableTitle(h, title),
				DividedList(h, { as: "div", className: "overflow-hidden" }).children(
					Arr.map(entries, ([attrKey, value]) =>
						AttributeRowView(h, state, events, { scope, attrKey, value, isFilterable }),
					),
					Arr.map(removed, (attrKey) => RemovedAttributeRow(h, attrKey)),
				),
			)

/** The `gen_ai.*` fields under plain-language labels. */
const GenAiSection = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	scope: AttributeScope,
	groups: ReadonlyArray<GenAiGroup>,
	isFilterable: boolean,
) =>
	groups.length > 0 &&
	h.div.class("space-y-1.5").children(
		TableTitle(h, "AI attributes"),
		DividedList(h, { as: "div", className: "overflow-hidden" }).children(
			Arr.map(groups, (group) =>
				h.div.children(
					h.div
						.class("px-1.5 py-1.5 text-2xs font-semibold text-foreground-soft")
						.children(group.label),
					h.div
						.class("divide-y divide-border-subtle border-t border-border-subtle bg-surface-faint")
						.children(
							Arr.map(group.fields, (field) =>
								AttributeRowView(h, state, events, {
									scope,
									attrKey: field.key,
									value: field.rawValue,
									displayKey: field.label,
									displayValue: field.value,
									plainKey: true,
									isFilterable,
								}),
							),
						),
				),
			),
		),
	)

/** AI block, the raw table, and Maple's own `maple_` keys collapsed below. */
export const AttributesSection = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	scope: AttributeScope,
	attributes: Readonly<Record<string, string>>,
	title: string,
	options: Readonly<{ isFilterable?: boolean | undefined }> = {},
) => {
	const isFilterable = options.isFilterable ?? true
	const { groups, rest } = splitGenAiAttributes({ ...attributes })
	// `maple.redacted.keys` is drawn as the rows it names, each key not sent with a value.
	const removed = removedKeysOf(attributes)
	const entries = Arr.filter(
		Rec.toEntries(rest),
		([key]) => key !== REDACTED_KEYS_ATTRIBUTE && !removed.includes(key),
	)
	const standard = Arr.filter(entries, ([key]) => !Str.startsWith("maple_")(key))
	const internal = Arr.filter(entries, ([key]) => Str.startsWith("maple_")(key))
	// Removed keys go where their key would have: Maple's own `maple_*` keys under Maple internal.
	const removedStandard = Arr.filter(removed, (key) => !Str.startsWith("maple_")(key))
	const removedInternal = Arr.filter(removed, (key) => Str.startsWith("maple_")(key))
	const internalCount = Num.sum(internal.length, removedInternal.length)
	const internalId = `internal:${scope}`
	return h.div.class("space-y-2").children(
		GenAiSection(h, state, events, scope, groups, isFilterable),
		(standard.length > 0 || removedStandard.length > 0 || groups.length === 0) &&
			AttributesTable(h, state, events, scope, standard, title, isFilterable, removedStandard),
		internalCount > 0 &&
			CollapsibleView(
				h,
				{
					isOpen: state.openIds.includes(internalId),
					onToggle: events.toggledCollapsible(internalId),
					panelId: `${internalId}-panel`,
					triggerClassName:
						"flex items-center gap-1 text-3xs text-muted-foreground hover:text-foreground active:text-foreground group",
					panelClassName: "mt-1",
					trigger: [
						Icon(h, "ChevronRightIcon", {
							size: 10,
							className: "transition-transform group-data-[panel-open]:rotate-90",
						}),
						"Maple internal (",
						String(internalCount),
						")",
					],
				},
				[
					AttributesTable(
						h,
						state,
						events,
						scope,
						internal,
						"Maple internal",
						isFilterable,
						removedInternal,
					),
				],
			),
	)
}

const EventAttributes = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	eventId: string,
	attributes: Readonly<Record<string, string>>,
) => {
	const removed = removedKeysOf(attributes)
	const entries = Arr.filter(
		Rec.toEntries(attributes),
		([key]) => key !== REDACTED_KEYS_ATTRIBUTE && !removed.includes(key),
	)
	return (
		(entries.length > 0 || removed.length > 0) &&
		KeyValueList(h, { className: "gap-0.5 text-2xs" }).children(
			Arr.map(entries, ([key, value]) => {
				const id = `${eventId}:attr:${key}`
				const hidden = wholeRedaction(value)
				return Option.isSome(hidden)
					? KeyValue(h, { label: key, mono: true }, [RedactedChip(h, hidden.value.kind)])
					: KeyValue(
							h,
							{
								label: key,
								mono: true,
								wrap: true,
								copy: { status: statusOf(state, id), onCopy: events.clickedCopy(id, value) },
							},
							hasRedaction(value) ? RedactedText(h, value) : [value],
						)
			}),
			Arr.map(removed, (key) => KeyValue(h, { label: key, mono: true }, [RemovedChip(h)])),
		)
	)
}

const StackTrace = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	eventId: string,
	stacktrace: string,
) => {
	const id = `${eventId}:stack`
	const isOpen = state.openIds.includes(id)
	return h.div.attrs({ [isOpen ? "data-open" : "data-closed"]: "", "data-slot": "collapsible" }).children(
		HStack(h, { gap: "1" }).children(
			CollapsibleTrigger(h, {
				isOpen,
				className:
					"group flex items-center gap-1 text-3xs text-muted-foreground hover:text-foreground active:text-foreground",
			})
				.on("click", events.toggledCollapsible(id))
				.children(
					Icon(h, "ChevronRightIcon", {
						size: 10,
						className: "transition-transform group-data-[panel-open]:rotate-90",
					}),
					"Stack trace",
				),
			SpanCopyButton(h, state, events, {
				id: `${id}:copy`,
				value: stacktrace,
				label: "stack trace",
				iconSize: 10,
			}),
		),
		isOpen &&
			h.pre
				.class(
					"mt-1 max-h-80 overflow-auto rounded-sm bg-surface-sunken p-2 font-mono text-3xs leading-relaxed",
				)
				.children(hasRedaction(stacktrace) ? RedactedText(h, stacktrace) : [stacktrace]),
	)
}

const EventRow = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	event: SpanEventData,
	index: number,
) => {
	const eventId = `event:${index}`
	const described = describeSpanEvent(event)
	const offset = h.span
		.attrs({ class: "w-20 shrink-0 text-3xs tabular-nums text-muted-foreground", title: event.timestamp })
		.children(formatEventOffset(event.offsetMs))
	if (described.kind === "event")
		return h.li
			.class("space-y-1 p-2")
			.children(
				HStack(h, { gap: "2", align: "baseline", shrink: true }).children(
					offset,
					Typography(h, { size: "xs", mono: true, truncate: true, className: "min-w-0" }).children(
						event.name === "" ? "(unnamed)" : event.name,
					),
				),
				EventAttributes(h, state, events, eventId, described.attributes),
			)
	return h.li.class("space-y-1 p-2").children(
		HStack(h, { gap: "2", align: "baseline", shrink: true }).children(
			offset,
			HStack(h, {
				gap: "1",
				align: "center",
				shrink: true,
				as: "span",
				className: "font-mono text-xs text-severity-error",
			}).children(
				Icon(h, "CircleXmarkIcon", { size: 12, className: "shrink-0 self-center" }),
				Typography(h, { truncate: true }).children(described.type ?? "exception"),
			),
		),
		described.message !== undefined &&
			h.p
				.class("font-mono text-xs whitespace-pre-wrap [overflow-wrap:anywhere]")
				.children(
					hasRedaction(described.message)
						? RedactedText(h, described.message)
						: [described.message],
				),
		described.stacktrace !== undefined && StackTrace(h, state, events, eventId, described.stacktrace),
		EventAttributes(h, state, events, eventId, described.attributes),
	)
}

/** The span's OTel events in time order, `exception` events expanded; nothing when there are none. */
export const SpanEventsSection = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	spanEvents: ReadonlyArray<SpanEventData>,
) =>
	spanEvents.length > 0 &&
	h.div
		.class("space-y-1")
		.children(
			Heading(h, { level: 4, variant: "label" }).children("Events (", String(spanEvents.length), ")"),
			DividedList(h, { as: "ul" }).children(
				Arr.map(spanEvents, (event, index) => EventRow(h, state, events, event, index)),
			),
		)

const copyOf = <M>(state: SpanPanelViewState, events: SpanPanelViewEvents<M>, id: string, value: string) => ({
	status: statusOf(state, id),
	onCopy: events.clickedCopy(id, value),
})

const LinkRow = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	link: SpanLinkData,
	index: number,
	onOpen: (link: SpanLinkData) => M,
) => {
	const linkId = `link:${index}`
	return h.li.class("space-y-1 p-2").children(
		KeyValueList(h, { className: "gap-0.5 text-2xs" }).children(
			KeyValue(h, { label: "Trace ID", mono: true }, [
				TextLinkButton(h, {
					tone: "foreground",
					isMono: true,
					className: "underline decoration-dotted",
				})
					.attrs({
						title: "Open this trace at the linked span",
						"aria-label": `Open linked span ${link.spanId} in trace ${link.traceId}`,
					})
					.on("click", onOpen(link))
					.children(link.traceId),
			]),
			KeyValue(
				h,
				{
					label: "Span ID",
					mono: true,
					copy: copyOf(state, events, `${linkId}:span`, link.spanId),
				},
				[link.spanId],
			),
			link.traceState !== "" &&
				KeyValue(
					h,
					{
						label: "Trace state",
						mono: true,
						wrap: true,
						copy: copyOf(state, events, `${linkId}:state`, link.traceState),
					},
					[link.traceState],
				),
		),
		EventAttributes(h, state, events, linkId, link.attributes),
	)
}

/**
 * The spans this span links to (a message's producer, a batch's members), each with the link's
 * own attributes; a row's trace id opens that trace at the linked span. Nothing without links.
 */
export const SpanLinksSection = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	links: ReadonlyArray<SpanLinkData>,
	onOpen: (link: SpanLinkData) => M,
) =>
	links.length > 0 &&
	h.div
		.class("space-y-1")
		.children(
			Heading(h, { level: 4, variant: "label" }).children("Links (", String(links.length), ")"),
			DividedList(h, { as: "ul" }).children(
				Arr.map(links, (link, index) => LinkRow(h, state, events, link, index, onOpen)),
			),
		)

const LinkingSpanRow = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	link: LinkingSpanData,
	index: number,
	timeZone: string,
	onOpen: (link: LinkingSpanData) => M,
) =>
	h.li.class("space-y-1 p-2").children(
		KeyValueList(h, { className: "gap-0.5 text-2xs" }).children(
			KeyValue(h, { label: "Span" }, [link.spanName]),
			KeyValue(h, { label: "Service" }, [
				ServiceLabel(h, { serviceName: link.serviceName, dot: "sm", size: "2xs" }),
			]),
			KeyValue(h, { label: "Trace ID", mono: true }, [
				TextLinkButton(h, {
					tone: "foreground",
					isMono: true,
					className: "underline decoration-dotted",
				})
					.attrs({
						title: "Open this trace at the linking span",
						"aria-label": `Open linking span ${link.spanId} in trace ${link.traceId}`,
					})
					.on("click", onOpen(link))
					.children(link.traceId),
			]),
			KeyValue(
				h,
				{
					label: "Span ID",
					mono: true,
					copy: copyOf(state, events, `linked-from:${index}:span`, link.spanId),
				},
				[link.spanId],
			),
			KeyValue(h, { label: "Started" }, [
				Timestamp(h, { value: link.startTime, timeZone, withMilliseconds: true }),
			]),
		),
	)

/**
 * The spans whose links name this span (a message's consumers, the batch a request joined),
 * newest first; a row's trace id opens that trace at the linking span. Nothing without any, and
 * nothing while the lookup runs or after it failed: the span's own detail does not wait on it.
 */
export const SpanLinkedFromSection = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	linkedFrom: SpanLinkedFrom | undefined,
	timeZone: string,
	onOpen: (link: LinkingSpanData) => M,
) =>
	linkedFrom !== undefined &&
	linkedFrom.spans.length > 0 &&
	h.div
		.class("space-y-1")
		.children(
			Heading(h, { level: 4, variant: "label" }).children(
				"Linked from (",
				String(linkedFrom.spans.length),
				linkedFrom.truncated ? "+" : "",
				")",
			),
			DividedList(h, { as: "ul" }).children(
				Arr.map(linkedFrom.spans, (link, index) =>
					LinkingSpanRow(h, state, events, link, index, timeZone, onOpen),
				),
			),
		)

const SCOPE_ID = "scope"

/** The instrumentation library that made the span; nothing when the SDK named none. */
export const SpanScopeSection = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	scope: SpanScopeData | undefined,
) => {
	if (scope === undefined) return false
	const fields = Arr.filter(
		[
			{ label: "Name", id: "name", value: scope.name },
			{ label: "Version", id: "version", value: scope.version },
			{ label: "Schema URL", id: "schema-url", value: scope.schemaUrl },
		],
		(field) => field.value !== "",
	)
	if (fields.length === 0 && Rec.isEmptyReadonlyRecord(scope.attributes)) return false
	return h.div.class("space-y-1").children(
		Heading(h, { level: 4, variant: "label" }).children("Instrumentation scope"),
		h.div.class("rounded-md border p-2 space-y-1").children(
			fields.length > 0 &&
				KeyValueList(h, { className: "gap-0.5 text-2xs" }).children(
					Arr.map(fields, (field) =>
						KeyValue(
							h,
							{
								label: field.label,
								mono: true,
								wrap: true,
								copy: copyOf(state, events, `${SCOPE_ID}:${field.id}`, field.value),
							},
							[field.value],
						),
					),
				),
			EventAttributes(h, state, events, SCOPE_ID, scope.attributes),
		),
	)
}

const COLLAPSED_LINES = 3
const LINE_HEIGHT = 1.625
const BODY_ID = "error-body"

export type SpanErrorInput = Readonly<{
	message: string
	prompt: Readonly<{ serviceName: string; operation: string; attributes: Readonly<Record<string, string>> }>
	/** A short tag beside the title (the agent popover's `error.type`). */
	badge?: string | undefined
	className?: string | undefined
}>

/** The span's error, clamped to three lines, with a "Copy as prompt" payload. */
export const SpanErrorSection = <M>(
	h: Html.H<M>,
	state: SpanPanelViewState,
	events: SpanPanelViewEvents<M>,
	input: SpanErrorInput,
) => {
	const { message } = input
	const body = parseErrorBody(message)
	const isLong = Str.split("\n")(body.full).length > COLLAPSED_LINES || message.length > 160
	const isClamped = isLong && !state.isErrorExpanded
	const status = statusOf(state, BODY_ID)
	return h.div
		.class(
			cn(
				"mx-3 my-2 rounded-md border border-severity-error-a3 bg-severity-error-a1 p-3",
				input.className,
			),
		)
		.children(
			HStack(h, { gap: "2", shrink: true }).children(
				Icon(h, "CircleWarningIcon", { size: 14, className: "shrink-0 text-severity-error" }),
				Eyebrow(h, { variant: "label", tone: "error", className: "shrink-0" }, ["Error"]),
				input.badge !== undefined &&
					input.badge !== "" &&
					Typography(h, {
						size: "2xs",
						tone: "soft",
						mono: true,
						truncate: true,
						className: "min-w-0",
					})
						.attr("title", input.badge)
						.children(input.badge),
				body.format === "json" &&
					HStack(h, {
						gap: "1",
						align: "center",
						as: "span",
						className:
							"shrink-0 rounded-sm border border-severity-error-a3 px-1 py-px font-mono text-4xs text-severity-error uppercase",
					})
						.attr("title", "JSON payload")
						.children(Icon(h, "BracketsCurlyIcon", { size: 9 }), "json"),
				SpanCopyButton(h, state, events, {
					id: "error-prompt",
					value: formatErrorPrompt({
						message,
						serviceName: input.prompt.serviceName,
						operation: input.prompt.operation,
						attributes: { ...input.prompt.attributes },
					}),
					label: "error as an AI prompt",
					idleIcon: "SparkleIcon",
					iconSize: 12,
					tooltipId: "span-panel-error-prompt",
					className:
						"ml-auto size-5 shrink-0 rounded-sm text-muted-foreground hover:bg-severity-error-a2 active:bg-severity-error-a2 hover:text-severity-error active:text-severity-error sm:size-5",
				}),
			),
			Pressable(h, {
				label: "Copy error message",
				className: cn(
					"mt-1.5 block w-full cursor-copy rounded-sm text-left font-mono text-2xs text-foreground-soft leading-relaxed",
					"duration-150 hover:text-foreground active:text-foreground motion-reduce:transition-none",
					"data-[copy-status=copied]:text-severity-info",
				),
			})
				.attrs({ "data-copy-status": status, title: "Click to copy" })
				.on("click", events.clickedCopy(BODY_ID, body.full))
				.children(
					h.pre
						.attrs({
							class: cn(
								"whitespace-pre-wrap break-words",
								isClamped &&
									"overflow-hidden [mask-image:linear-gradient(to_bottom,black_calc(100%-1.25em),transparent)]",
							),
							style: isClamped
								? styleText({
										"max-height": `${Num.multiply(COLLAPSED_LINES, LINE_HEIGHT)}em`,
									})
								: undefined,
						})
						.children(
							body.format === "json"
								? Arr.map(tokenizeJson(body.full), (token) =>
										h.span
											.attr("style", styleText({ color: JSON_TOKEN_COLOR[token.type] }))
											.children(token.text),
									)
								: Arr.map(splitErrorText(body.full), (line) =>
										h.span
											.class(cn("block", line.frame && "text-foreground-subtle"))
											.children(line.text === "" ? " " : line.text),
									),
						),
				),
			isLong &&
				TextLinkButton(h, { tone: "muted", size: "2xs", className: "mt-1 rounded-sm" })
					.attr("aria-expanded", `${state.isErrorExpanded}`)
					.on("click", events.toggledErrorExpanded)
					.children(state.isErrorExpanded ? "Show less" : "Show more"),
		)
}
