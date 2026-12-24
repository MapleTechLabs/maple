/**
 * The log sheet's markup (Effect UI), as `../log-sheet/view-*` draws it: the hero, the meta strip,
 * the error banner, the trace timeline, the surrounding logs and the raw JSON.
 */
import { Component, Mount, type View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { SpanId, TraceId } from "@maple/domain"
import { warehouseDateTimeToIso } from "@maple/query-client"
import { formatDuration } from "@maple/domain/format"
import { parseErrorBody } from "@maple/ui/lib/error-body"
import { formatErrorPrompt } from "@maple/ui/lib/error-prompt"
import { shortId } from "@maple/ui/lib/ids"
import { getSeverityColor, getSeverityInk, SEVERITY_COLORS } from "@maple/ui/lib/severity"
import { formatCompactTimeInTimezone, formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Effect, Option, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { type LoadFailure, toLoadFailure } from "../../data/load-failure"
import { BorderedBox } from "../../kit/BorderedBox"
import { Button, LinkButton } from "../../kit/Button"
import { CopyButtonView, type CopyStatus } from "../../kit/CopyButton"
import { Badge, BadgeLink, Separator } from "../../kit/Display"
import { EmptyMessage } from "../../kit/Empty"
import { ErrorSection } from "../../kit/ErrorSection"
import { ErrorState } from "../../kit/ErrorState"
import { Heading } from "../../kit/Heading"
import { DisclosureChevron } from "../../kit/DisclosureChevron"
import { Icon } from "../../kit/Icon"
import { CappedCode, LogMessageView } from "../../kit/logs/LogMessage"
import { SeverityBadge } from "../../kit/logs/SeverityBadge"
import { Pressable } from "../../kit/Pressable"
import { ServiceLabel } from "../../kit/ServiceLabel"
import { Skeleton, SkeletonList } from "../../kit/Skeleton"
import { HStack, VStack } from "../../kit/Stack"
import { hstackClass } from "../../kit/stack.helpers"
import { TextLinkButton } from "../../kit/TextLink"
import { Timestamp } from "../../kit/Timestamp"
import { ToggleGroup } from "../../kit/ToggleGroup"
import type { TooltipParts } from "../../kit/Tooltip"
import { timestampTrigger } from "../../kit/TooltipTrigger"
import { Typography } from "../../kit/Typography"
import { styleText } from "../../kit/style-text"
import { ROW_LINE_CHARS } from "../../lib/display-text"
import { encodeLogKey } from "../../lib/log-key"
import { logMessageOf } from "../../kit/logs/log-message.helpers"
import { type LogRecord, severityLabel } from "../../kit/logs/log-row-view"
import { stripClass } from "../../kit/rule.helpers"
import { typographyClass } from "../../kit/typography.helpers"
import { buildLogJsonPayload } from "../log-sheet/derive"
import {
	contextKey,
	instanceAttribute,
	mergeLogContext,
	timestampMs,
	TRACE_LOG_LIMIT,
} from "../log-sheet/panels"
import { droppedAttributesLabel, logEventName, observedDelay } from "../log-fidelity"
import type { TraceSpans } from "../log-source"
import { COPYABLE_CLASS } from "../classes"

/** Where the app sends a log's trace link (at its span when it can). */
export type TraceHref = (traceId: TraceId, spanId: SpanId | undefined, timestamp: string) => string

/** What the markup reads: the component's state and the messages its controls send. */
export type SheetState<M> = Readonly<{
	id: string
	log: LogRecord
	timeZone: string
	hourCycle: "h12" | "h23" | undefined
	traceHref: TraceHref
	logPagePath: string | null
	isHeroExpanded: boolean
	isErrorExpanded: boolean
	copyStatusOf: (copyId: string) => CopyStatus
	/** The instance the context reads, when the log names one and it is the chosen scope. */
	scopedInstance: Readonly<{ key: string; value: string }> | undefined
	scopeValue: "instance" | "service"
	scopeHighlight: number
	traceLogs: AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure>
	traceSpans: AsyncResult.AsyncResult<TraceSpans, LoadFailure>
	contextBefore: AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure>
	contextAfter: AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure>
	messages: Readonly<{
		clickedCopy: (copyId: string, text: string) => M
		clickedCopyPermalink: (copyId: string, path: string) => M
		clickedShowFullMessage: M
		toggledErrorExpanded: M
		clickedLog: (log: LogRecord) => M
		clickedScope: (value: string, index: number) => M
		pressedScopeArrow: (index: number) => M
		clickedTraceLink?: M | undefined
	}>
}>

type Children<M> = ReadonlyArray<View.Content<M> | string | false>

const ROW_CLASS = "flex w-full items-center gap-2 px-2 py-1"
const QUIET_SEVERITIES = new Set(["DEBUG", "TRACE"])

const TRIGGERS = {
	json: "copy-json",
	link: "copy-link",
	page: "open-full-page",
	prompt: "copy-prompt",
} as const

export const triggerIdOf = (id: string, trigger: keyof typeof TRIGGERS): string =>
	`${id}-${TRIGGERS[trigger]}`

/** The tooltip follows the copy status. */
const copyTooltipText = (status: CopyStatus, label: string, copiedLabel = "Copied"): string =>
	status === "copied" ? copiedLabel : status === "error" ? "Couldn't copy" : `Copy ${label}`

/** The sheet's one tooltip text, by the trigger it is anchored to. */
export const tooltipContent = <M>(state: SheetState<M>, triggerId: string): string => {
	if (triggerId === triggerIdOf(state.id, "page")) return "Open in full page"
	if (triggerId === triggerIdOf(state.id, "link"))
		return copyTooltipText(state.copyStatusOf("meta-link"), "link to log", "Link copied")
	if (triggerId === triggerIdOf(state.id, "prompt"))
		return copyTooltipText(state.copyStatusOf("error-prompt"), "error as an AI prompt", "Prompt copied")
	return copyTooltipText(state.copyStatusOf("meta-json"), "log JSON")
}

/** A faint wash of the severity colour; unknown levels keep the plain border. */
const heroToneStyle = (severity: string): Readonly<Record<string, string>> | undefined => {
	const color = SEVERITY_COLORS[Str.toUpperCase(severity)]
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(color), (color) => ({
			backgroundColor: `color-mix(in oklch, ${color} 5%, transparent)`,
			borderColor: `color-mix(in oklch, ${color} 20%, transparent)`,
		})),
	)
}

/** `CopyableValue`: inline text that copies itself, tinted by the copy's outcome. */
const Copyable = <M>(
	h: Html.H<M>,
	state: SheetState<M>,
	copyId: string,
	value: string,
	children: Children<M>,
) => {
	const status = state.copyStatusOf(copyId)
	return Pressable(h, {
		label: "Copy value",
		className: cn(
			COPYABLE_CLASS,
			status === "idle" && "hover:bg-surface-sunken active:bg-surface-sunken",
			status === "copied" && "bg-severity-info-a3",
			status === "error" && "bg-severity-error-a3",
		),
	})
		.attr("title", "Click to copy")
		.on("click", state.messages.clickedCopy(copyId, value))
		.children(children)
}

/** The hero's close icon; the sheet wraps it in the Dialog's `close` part. */
export const HeroCloseButton = <M>(h: Html.H<M>) =>
	Button(h, { variant: "ghost", size: "icon", className: "ml-auto shrink-0", slot: "sheet-close" }, [
		Icon(h, "XmarkIcon", { size: 16 }),
	]).attrs({ "aria-label": "Close", tabindex: "0" })

const SeverityTrigger = <M>(h: Html.H<M>, log: LogRecord) =>
	HStack(h, { align: "stretch", inline: true, as: "span", className: "cursor-help" })
		.attrs({
			"data-base-ui-tooltip-trigger": "",
			"data-slot": "tooltip-trigger",
			id: "log-detail-severity-trigger",
		})
		.children(SeverityBadge(h, { severity: log.severityText, severityNumber: log.severityNumber }))

/** `close`: the sheet's close button, or `false` on a log's own page. */
export const HeroHeader = <M>(h: Html.H<M>, state: SheetState<M>, close: View.Content<M> | false) => {
	const { log } = state
	const message = logMessageOf(log.body)
	const tone = heroToneStyle(severityLabel(log.severityText, log.severityNumber))
	const root = h.div.class(stripClass("header", "shrink-0"))
	return (tone === undefined ? root : root.attr("style", styleText(tone))).children(
		HStack(h, { gap: "2" }).children(
			SeverityTrigger(h, log),
			Badge(h, { variant: "outline", size: "xs" }).children(
				Copyable(h, state, "hero-service", log.serviceName, [
					ServiceLabel(h, { serviceName: log.serviceName, dot: "sm", truncate: "none" }),
				]),
			),
			close,
		),
		h.div.class("mt-3").children(
			HStack(h, { gap: "1", align: "start" }).children(
				LogMessageView(h, message, state.isHeroExpanded),
				CopyButtonView(h, {
					status: state.copyStatusOf("hero-message"),
					label: "message",
					iconSize: 12,
					className: "-mt-0.5 shrink-0",
				}).on("click", state.messages.clickedCopy("hero-message", message.copyValue)),
			),
			message.isLong &&
				TextLinkButton(h, { tone: "muted", size: "3xs", className: cn("flex gap-1", "mt-1.5") })
					.on("click", state.messages.clickedShowFullMessage)
					.children(
						state.isHeroExpanded ? "Show less" : "Show full message",
						DisclosureChevron(h, { isOpen: state.isHeroExpanded, direction: "down", size: 10 }),
					),
		),
	)
}

/** The sheet's one Tooltip: a trigger part per control, the portal placed after the strip. */
export type SheetTooltip = TooltipParts | null

type TriggerTarget = Parameters<TooltipParts["trigger"]>[0]

/** `button` as the tooltip's trigger `id`, or as it is without a tooltip. */
const asTrigger = <B extends TriggerTarget>(tooltip: SheetTooltip, id: string, button: B) =>
	tooltip === null ? button : tooltip.trigger(button, id)

/** "Open in full page" and the permalink copy, where the app has a page for one log. */
const LogPageControls = <M>(
	h: Html.H<M>,
	state: SheetState<M>,
	logPagePath: string,
	showOpenFullPage: boolean,
	tooltip: SheetTooltip,
): Children<M> => {
	const path = `${logPagePath}${encodeLogKey(state.log)}`
	return [
		showOpenFullPage &&
			asTrigger(
				tooltip,
				triggerIdOf(state.id, "page"),
				LinkButton(h, { size: "icon-xs", variant: "ghost-muted", slot: "icon-button", href: path }, [
					Icon(h, "ExternalLinkIcon"),
				]).attr("aria-label", "Open in full page"),
			),
		asTrigger(
			tooltip,
			triggerIdOf(state.id, "link"),
			CopyButtonView(h, {
				status: state.copyStatusOf("meta-link"),
				label: "Link to log",
				idleIcon: "LinkIcon",
				iconSize: 13,
				slot: "tooltip-trigger",
			}),
		).on("click", state.messages.clickedCopyPermalink("meta-link", path)),
	]
}

export const MetaStrip = <M>(
	h: Html.H<M>,
	state: SheetState<M>,
	tooltip: SheetTooltip,
	showOpenFullPage = true,
) => {
	const { log, timeZone, hourCycle } = state
	const eventName = logEventName(log)
	return HStack(h, {
		gap: "2",
		align: "center",
		className: "overflow-x-auto border-b px-4 py-1.5 text-xs shrink-0 whitespace-nowrap",
	}).children(
		HStack(h, { gap: "1.5", className: "shrink-0" }).children(
			Icon(h, "ClockIcon", { size: 12, className: "text-muted-foreground" }),
			Typography(h, { mono: true }).children(
				Copyable(h, state, "meta-time", log.timestamp, [
					Timestamp(h, {
						value: log.timestamp,
						timeZone,
						withMilliseconds: true,
						className: "cursor-pointer",
						label: formatTimestampInTimezone(log.timestamp, {
							timeZone,
							withMilliseconds: true,
							...Option.match(Option.fromUndefinedOr(hourCycle), {
								onNone: () => undefined,
								onSome: (hourCycle) => ({ hourCycle }),
							}),
						}),
					}),
				]),
			),
		),
		log.traceId !== undefined &&
			log.traceId !== "" &&
			BadgeLink(h, {
				variant: "live-outline",
				size: "dense",
				mono: true,
				weight: "normal",
				className: "h-auto px-1.5 py-0.5 sm:h-auto",
				href: state.traceHref(log.traceId, log.spanId, log.timestamp),
			})
				.attr("title", `View trace ${log.traceId}`)
				.on("click", ({ button, meta, ctrl, shift, alt }) =>
					button === 0 && !meta && !ctrl && !shift && !alt
						? state.messages.clickedTraceLink
						: undefined,
				)
				.children(
					Icon(h, "PulseIcon", { size: 12, className: "size-3" }),
					"trace:",
					shortId(log.traceId, "trace"),
				),
		log.spanId !== undefined &&
			log.spanId !== "" &&
			Typography(h, { size: "2xs", tone: "muted", mono: true, className: "shrink-0" }).children(
				Copyable(h, state, "meta-span", log.spanId, ["span:", shortId(log.spanId, "span")]),
			),
		// The instrumentation scope (library or logger) that emitted the record, with its version.
		log.scopeName !== undefined &&
			log.scopeName !== "" &&
			Typography(h, { size: "2xs", tone: "muted", mono: true, className: "min-w-0 truncate" }).children(
				Copyable(h, state, "meta-scope", log.scopeName, [
					"scope:",
					log.scopeName,
					log.scopeVersion === undefined || log.scopeVersion === "" ? "" : ` ${log.scopeVersion}`,
				]),
			),
		// An OTel event says what it is in its name; its body is often empty.
		eventName !== "" &&
			Typography(h, { size: "2xs", tone: "muted", mono: true, className: "shrink-0" }).children(
				Copyable(h, state, "meta-event", eventName, ["event:", eventName]),
			),
		// Only where the pipeline saw the record at another instant than its own time.
		Option.match(observedDelay(log), {
			onNone: () => false,
			onSome: (delay) =>
				Typography(h, {
					size: "2xs",
					tone: delay.delayMs < 0 ? "warning" : "muted",
					className: "shrink-0",
				})
					.attr(
						"title",
						`First seen by the collection pipeline at ${formatTimestampInTimezone(
							warehouseDateTimeToIso(delay.observedTimestamp),
							{ timeZone, withMilliseconds: true },
						)}${delay.delayMs < 0 ? ", before the record's own time: the clocks disagree" : ""}`,
					)
					.children(delay.label),
		}),
		Option.match(droppedAttributesLabel(log), {
			onNone: () => false,
			onSome: (label) =>
				Typography(h, { size: "2xs", tone: "warning", className: "shrink-0" })
					.attr("title", "The SDK left these off the record at its attribute limit")
					.children(label),
		}),
		HStack(h, { gap: "0.5", align: "center", className: "ml-auto shrink-0" }).children(
			state.logPagePath === null
				? []
				: LogPageControls(h, state, state.logPagePath, showOpenFullPage, tooltip),
			asTrigger(
				tooltip,
				triggerIdOf(state.id, "json"),
				CopyButtonView(h, {
					status: state.copyStatusOf("meta-json"),
					label: "Log JSON",
					iconSize: 13,
					slot: "tooltip-trigger",
				}),
			).on("click", state.messages.clickedCopy("meta-json", buildLogJsonPayload(log))),
		),
	)
}

export const showsErrorBanner = (log: LogRecord): boolean => {
	const severity = Str.toUpperCase(severityLabel(log.severityText, log.severityNumber))
	return severity === "ERROR" || severity === "FATAL" || severity === "CRITICAL"
}

/** The error banner: the exception message (else the body), its type and a prompt to copy. */
export const ErrorBanner = <M>(h: Html.H<M>, state: SheetState<M>, tooltip: SheetTooltip) => {
	const { log } = state
	const message = log.logAttributes["exception.message"] ?? log.logAttributes["error.message"] ?? log.body
	if (message === "") return null
	return h.div.class("contents").children(
		ErrorSection(h, {
			message,
			title: Str.toUpperCase(log.severityText) === "FATAL" ? "Fatal" : "Error",
			badge: log.logAttributes["exception.type"] ?? log.logAttributes["error.type"],
			isExpanded: state.isErrorExpanded,
			onToggle: state.messages.toggledErrorExpanded,
			bodyStatus: state.copyStatusOf("error-body"),
			onCopyBody: state.messages.clickedCopy("error-body", parseErrorBody(message).full),
			prompt: {
				status: state.copyStatusOf("error-prompt"),
				onCopy: state.messages.clickedCopy(
					"error-prompt",
					formatErrorPrompt({
						message,
						serviceName: log.serviceName,
						attributes: { ...log.logAttributes },
					}),
				),
				asTrigger: (button) => asTrigger(tooltip, triggerIdOf(state.id, "prompt"), button),
			},
		}),
	)
}

/** The selected row centred inside its list only (never scrolling the page). */
export const CenterContextRow = Mount.make("CenterLogContextRow", {}, (element: HTMLElement) =>
	Effect.sync(() => {
		const list = element.parentElement
		if (list !== null)
			list.scrollTop = Num.subtract(
				element.offsetTop,
				Num.divideUnsafe(Num.subtract(list.clientHeight, element.offsetHeight), 2),
			)
		return Component.noop
	}),
)

/** `scrollIntoView({ block: "nearest" })` on the timeline's current log, from its first cell. */
export const RevealTimelineRow = Mount.make("RevealLogTimelineRow", {}, (element: HTMLElement) =>
	Effect.sync(() => {
		element.parentElement?.scrollIntoView({ block: "nearest" })
		return Component.noop
	}),
)

const RowSkeleton = <M>(h: Html.H<M>, rows: number, widths: readonly [string, string]) =>
	SkeletonList(h, {
		rows,
		className: "gap-0 overflow-hidden rounded-md border",
		renderRow: () =>
			HStack(h, {
				gap: "2",
				align: "center",
				className: "border-b px-2 py-1.5 last:border-b-0",
			}).children(
				Skeleton(h, { className: cn("h-3 shrink-0", widths[0]) }),
				Skeleton(h, { className: cn("h-3 shrink-0", widths[1]) }),
				Skeleton(h, { className: "h-3 flex-1" }),
			),
	})

/** `HH:MM:SS` at full strength, the milliseconds a step back. */
const LogTime = <M>(h: Html.H<M>, timestamp: string, timeZone: string): Children<M> => {
	const formatted = formatCompactTimeInTimezone(timestamp, { timeZone })
	return Option.match(Str.lastIndexOf(".")(formatted), {
		onNone: () => [formatted],
		onSome: (dot) => [
			Str.slice(0, dot)(formatted),
			Typography(h, { tone: "subtle" }).children(Str.slice(dot)(formatted)),
		],
	})
}

/** The text before the first newline, without splitting the rest of a long body. */
const firstLine = (text: string): string =>
	Option.match(Str.indexOf("\n")(text), { onNone: () => text, onSome: (end) => Str.slice(0, end)(text) })

const ContextList = <M>(
	h: Html.H<M>,
	state: SheetState<M>,
	rows: ReadonlyArray<LogRecord>,
	className: string | undefined,
) => {
	if (rows.length <= 1) return EmptyMessage(h).children("No other logs around this one")
	const selectedKey = contextKey(state.log)
	return h.ul
		.key(selectedKey)
		.class(cn("relative min-h-0 flex-1 overflow-y-auto rounded-md border", className))
		.children(
			Arr.map(rows, (row) => {
				const key = contextKey(row)
				const isCurrent = key === selectedKey
				const cells = [
					h.time
						.attrs({
							class: "w-24 shrink-0 tabular-nums text-foreground-soft",
							"data-base-ui-tooltip-trigger": "",
							...timestampTrigger({
								epochMs: timestampMs(row.timestamp),
								timeZone: state.timeZone,
							}),
						})
						.children(LogTime(h, row.timestamp, state.timeZone)),
					h.span
						.class(
							"w-11 shrink-0 text-3xs font-semibold uppercase leading-4 tracking-caption tabular-nums",
						)
						.attr("style", styleText({ color: getSeverityInk(row.severityText) }))
						.children(row.severityText),
					h.span
						.class(
							cn(
								typographyClass({ truncate: true, className: "min-w-0 flex-1" }),
								isCurrent
									? "text-foreground"
									: QUIET_SEVERITIES.has(Str.toUpperCase(row.severityText))
										? "text-muted-foreground"
										: "text-foreground-soft",
							),
						)
						.children(Str.slice(0, ROW_LINE_CHARS)(firstLine(row.body))),
				]
				const item = h.li
					.key(key)
					.class("border-b border-l-2 border-b-border-subtle font-mono text-xs last:border-b-0")
					.attr("aria-current", isCurrent ? "true" : undefined)
					.attr("style", styleText({ borderLeftColor: getSeverityColor(row.severityText) }))
				return (isCurrent ? item.onMount(CenterContextRow({})) : item).children(
					isCurrent
						? HStack(h, { className: cn(ROW_CLASS, "bg-primary-a1") }).children(cells)
						: Pressable(h, {
								className: cn(
									ROW_CLASS,
									"cursor-pointer text-left hover:bg-surface-sunken active:bg-surface-sunken outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
								),
							})
								.on("click", state.messages.clickedLog(row))
								.children(cells),
				)
			}),
		)
}

/** Both sides of the context, merged around the log once both answered. */
const contextRows = <M>(
	state: SheetState<M>,
): AsyncResult.AsyncResult<ReadonlyArray<LogRecord>, LoadFailure> => {
	const { contextBefore: before, contextAfter: after } = state
	if (AsyncResult.isFailure(before)) return before
	if (AsyncResult.isFailure(after)) return after
	return AsyncResult.isSuccess(before) && AsyncResult.isSuccess(after)
		? AsyncResult.success(mergeLogContext(state.log, before.value, after.value))
		: AsyncResult.initial()
}

/** The logs around this one from its instance, or its whole service. */
export const ContextPanel = <M>(h: Html.H<M>, state: SheetState<M>, listClassName?: string) => {
	const { log } = state
	const instance = instanceAttribute(log)
	const scoped = state.scopedInstance
	const failed = (failure: LoadFailure) =>
		ErrorState(h, { failure, title: "Couldn't load surrounding logs", variant: "inline" })
	return VStack(h, { gap: "1.5", className: "h-full min-h-0" }).children(
		HStack(h, { gap: "2", className: "shrink-0" }).children(
			Heading(h, { level: 4, variant: "label" }).children(
				"Surrounding logs",
				h.span
					.class("ml-1 font-normal text-foreground-subtle")
					.children(scoped === undefined ? log.serviceName : `${scoped.key}=${scoped.value}`),
			),
			instance !== undefined &&
				ToggleGroup(h, {
					label: "Context scope",
					values: [state.scopeValue],
					highlightedIndex: state.scopeHighlight,
					onClick: state.messages.clickedScope,
					onArrow: state.messages.pressedScopeArrow,
					items: [
						{ value: "instance", label: "Instance" },
						{ value: "service", label: "Service" },
					],
					variant: "outline",
					size: "xs",
					className: "ml-auto",
				}),
		),
		Number.isNaN(timestampMs(log.timestamp))
			? EmptyMessage(h).children("This log has no readable timestamp")
			: AsyncResult.matchWithError(contextRows(state), {
					onInitial: () => RowSkeleton(h, 8, ["w-16", "w-8"]),
					onError: failed,
					onDefect: (defect) => failed(toLoadFailure(defect)),
					onSuccess: ({ value }) => ContextList(h, state, value, listClassName),
				}),
	)
}

/** `+12.0ms` within the trace; negative is clock skew. */
const timelineOffset = (ms: number): string => (ms < 0 ? `−${formatDuration(-ms)}` : `+${formatDuration(ms)}`)

const isCurrentLog = (log: LogRecord, current: LogRecord): boolean =>
	log.timestamp === current.timestamp && log.spanId === current.spanId && log.body === current.body

/** A long trace returns its newest logs only: an older one on show is added, so the timeline has it. */
const withCurrentLog = (data: ReadonlyArray<LogRecord>, current: LogRecord): ReadonlyArray<LogRecord> =>
	Arr.some(data, (log) => isCurrentLog(log, current)) ? data : [...data, current]

const TimelineRows = <M>(h: Html.H<M>, state: SheetState<M>, data: ReadonlyArray<LogRecord>) => {
	const current = state.log
	const logs = Arr.sort(withCurrentLog(data, current), (a: LogRecord, b: LogRecord) =>
		Str.localeCompare(b.exactTimestamp)(a.exactTimestamp),
	)
	if (logs.length <= 1) return EmptyMessage(h).children("No other logs in this trace")
	const spans = AsyncResult.isSuccess(state.traceSpans) ? state.traceSpans.value : undefined
	const spanStart =
		spans !== undefined && spans.traceStartTime !== null ? timestampMs(spans.traceStartTime) : Number.NaN
	const hasSpanStart = Number.isFinite(spanStart)
	const traceStart = hasSpanStart ? spanStart : timestampMs(logs[0]?.timestamp ?? "")
	const spanNames = new Map(
		spans === undefined ? [] : Arr.map(spans.spanNames, (span) => [span.spanId, span.spanName]),
	)
	return BorderedBox(h, { overflow: "hidden" }).children(
		Arr.map(logs, (log, index) => {
			const isCurrent = isCurrentLog(log, current)
			const relativeMs = Num.subtract(timestampMs(log.timestamp), traceStart)
			const previous = index > 0 ? logs[Num.decrement(index)] : undefined
			const spanChanged =
				previous !== undefined && previous.spanId !== log.spanId ? log.spanId : undefined
			const rowClass = hstackClass({
				gap: "1.5",
				className: cn(
					"w-full border-l-2 px-2 py-1 text-left text-xs font-mono border-b border-border last:border-b-0 outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring",
					isCurrent
						? "cursor-default bg-primary-a1"
						: "hover:bg-surface-sunken active:bg-surface-sunken",
				),
			})
			const row = Pressable(h, { className: rowClass }).attr(
				"style",
				styleText({ borderLeftColor: getSeverityColor(log.severityText) }),
			)
			return (
				h.div
					// Counted from the newest: the added log is the oldest, and leaves when another one opens.
					.key(
						`${log.timestamp}-${log.spanId}-${Str.slice(0, 20)(log.body)}-${Num.subtract(logs.length, index)}`,
					)
					.children(
						spanChanged !== undefined &&
							HStack(h, {
								gap: "2",
								align: "center",
								className: "px-2 py-0.5 bg-surface-sunken",
							}).children(
								Separator(h, "horizontal", "flex-1"),
								h.span
									.class(
										"text-4xs font-mono text-foreground-subtle shrink-0 truncate max-w-[200px]",
									)
									.children(spanNames.get(spanChanged) ?? shortId(spanChanged, "span")),
								Separator(h, "horizontal", "flex-1"),
							),
						// One element either way, so opening a log by keyboard keeps focus on its row.
						(isCurrent
							? row.attr("aria-current", "true")
							: row.on("click", state.messages.clickedLog(log))
						).children(
							(isCurrent
								? h.span.key("current").onMount(RevealTimelineRow({}))
								: h.span.key("other")
							)
								.attrs({
									class: cn(
										"text-3xs tabular-nums shrink-0 w-[56px] truncate text-right",
										relativeMs < 0 ? "text-severity-warn" : "text-muted-foreground",
									),
									title: hasSpanStart
										? "Offset from the trace start"
										: "Offset from the first log shown",
								})
								.children(timelineOffset(relativeMs)),
							log.serviceName !== current.serviceName &&
								ServiceLabel(h, {
									serviceName: log.serviceName,
									dot: "sm",
									size: "3xs",
									tone: "subtle",
									className: "max-w-[72px] shrink-0",
								}),
							h.span
								.class(
									cn(
										"min-w-0 flex-1 truncate text-2xs",
										isCurrent ? "text-foreground" : "text-foreground-soft",
									),
								)
								.children(log.body),
						),
					)
			)
		}),
	)
}

/** This log's trace, its newest logs when there are many, with span boundaries; `null` outside a trace. */
export const TraceTimeline = <M>(h: Html.H<M>, state: SheetState<M>) => {
	if (state.log.traceId === undefined || state.log.traceId === "") return null
	const data = AsyncResult.isSuccess(state.traceLogs) ? state.traceLogs.value : undefined
	const count = data === undefined ? 0 : withCurrentLog(data, state.log).length
	// The read's own size says if it was cut; the added log does not count towards its limit.
	const isTruncated = data !== undefined && data.length >= TRACE_LOG_LIMIT
	const failed = (failure: LoadFailure) =>
		ErrorState(h, { failure, title: "Couldn't load trace logs", variant: "inline" })
	return h.div.class("space-y-1.5").children(
		Heading(h, { level: 4, variant: "label" }).children(
			"Trace Timeline",
			count > 1 &&
				h.span
					.attrs({
						class: "ml-1 text-foreground-subtle",
						title: isTruncated
							? `Showing the newest ${TRACE_LOG_LIMIT} logs of this trace`
							: undefined,
					})
					.children(isTruncated ? `${TRACE_LOG_LIMIT}+` : String(count)),
		),
		AsyncResult.matchWithError(state.traceLogs, {
			onInitial: () => RowSkeleton(h, 5, ["w-10", "w-16"]),
			onError: failed,
			onDefect: (defect) => failed(toLoadFailure(defect)),
			onSuccess: ({ value }) => TimelineRows(h, state, value),
		}),
	)
}

/** The raw panel: the JSON payload, highlighted, with its copy control. */
export const RawPanel = <M>(h: Html.H<M>, state: SheetState<M>) => {
	const payload = buildLogJsonPayload(state.log)
	return h.div.children(
		HStack(h, { align: "center", justify: "between", className: "mb-2" }).children(
			Typography(h, { size: "xs", tone: "muted", weight: "medium" }).children("JSON Payload"),
			CopyButtonView(h, {
				status: state.copyStatusOf("raw-json"),
				label: "Log JSON",
				idleLabel: "Copy",
				iconSize: 10,
				className: "h-5 px-1.5 text-3xs",
			}).on("click", state.messages.clickedCopy("raw-json", payload)),
		),
		CappedCode(
			h,
			payload,
			"rounded-md border bg-surface-sunken p-2 font-mono text-2xs leading-relaxed whitespace-pre-wrap break-all",
		),
	)
}
