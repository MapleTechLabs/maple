/** The trace page's pieces: header, anatomy strip, error callout, product events and the states. */
import type { Html } from "effect/ui/html"
import { parseWarehouseDateTime } from "@maple/query-client/datetime"
import { countLabel, formatDuration, formatPercent } from "@maple/ui/lib/format"
import { getHttpInfo, httpStatusTextClass } from "@maple/ui/lib/http"
import { shortId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { DocsLink } from "@maple/views/kit/DocsLink"
import { Heading } from "@maple/views/kit/Heading"
import { HttpSpanLabel } from "@maple/views/kit/HttpSpanLabel"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { DividedList } from "@maple/views/kit/Rule"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton, SkeletonList, SkeletonMeter } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TraceIdBadge } from "@maple/views/kit/TraceBadges"
import { Typography } from "@maple/views/kit/Typography"
import { ServiceSpectrumBar } from "@maple/views/kit/traces/ServiceSpectrumBar"
import { computeServiceShares, type ServiceShare } from "@maple/views/traces/service-shares"
import { collectTraceErrors, spanHttpStatus, type TraceErrors } from "@maple/views/traces/trace-errors"
import { type SpanNodeData, toSpanNodes, type TraceData } from "@maple/views/traces/trace-data"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option, Record as Rec } from "effect"
import { docsUrl } from "../../kit/docs"
import { AppRoute, hrefOf } from "../../route"
import { DetailTitle } from "../../kit/DetailHeader"
import { RelativeTime } from "../../kit/RelativeTime"
import { ResourceNotFound } from "../../kit/ResourceNotFound"
import type { ProductEvent } from "../../queries/traces"
import { correlationWindow } from "./trace-route"

/** A loaded trace: its data, its start and its root span (missing in a broken trace). */
export interface LoadedTrace {
	readonly data: TraceData
	readonly traceStartTime: string
	readonly rootSpan: SpanNodeData | undefined
}

/** No spans (or no start) is a trace that isn't there; a missing root still renders a body. */
export const selectTrace = (data: TraceData): Option.Option<LoadedTrace> =>
	data.spans.length === 0 || data.traceStartTime === undefined
		? Option.none()
		: Option.some({ data, traceStartTime: data.traceStartTime, rootSpan: data.rootSpans[0] })

// --- the header ----------------------------------------------------------------------------------

export const TitleContent = <M>(h: Html.H<M>, trace: LoadedTrace) => {
	const root = trace.rootSpan
	if (root === undefined) return undefined
	const isHttp =
		getHttpInfo({
			spanName: root.spanName,
			spanAttributes: { ...root.spanAttributes },
			spanKind: root.spanKind,
		}) !== null
	return DetailTitle(h, {
		kind: ["Trace", root.serviceName],
		titleText: root.spanName,
		title: isHttp
			? [
					HttpSpanLabel(h, {
						spanName: root.spanName,
						spanAttributes: root.spanAttributes,
						spanKind: root.spanKind,
						className: "gap-3",
					}),
				]
			: [root.spanName],
	})
}

/** "View logs (N)" when any log carries the trace id; nothing otherwise. */
export const LogsLink = <M>(h: Html.H<M>, traceId: string, trace: LoadedTrace, logsCount: number | null) =>
	Option.match(correlationWindow(trace.traceStartTime, trace.data.totalDurationMs), {
		onNone: () => null,
		onSome: ({ startTime, endTime }) =>
			logsCount === null || logsCount === 0
				? null
				: LinkButton(
						h,
						{
							variant: "outline",
							size: "sm",
							href: hrefOf(AppRoute.Logs({ search: { traceId, startTime, endTime } })),
						},
						[Icon(h, "FileIcon"), " View logs (", String(logsCount), ")"],
					),
	})

/** "View session replay" when a browser session observed the trace, seeking to the trace's start. */
export const ReplayLink = <M>(h: Html.H<M>, sessionId: string | null, at?: string) =>
	sessionId === null
		? null
		: LinkButton(
				h,
				{
					variant: "outline",
					size: "sm",
					href: hrefOf(
						AppRoute.Replay({
							sessionId,
							search: at !== undefined && at !== "" ? { at } : {},
						}),
					),
				},
				[Icon(h, "EyeIcon"), " View session replay"],
			)

// --- the anatomy strip ---------------------------------------------------------------------------

/** The absolute start in the viewer's zone, with its age. */
const StartedAt = <M>(h: Html.H<M>, startTime: string, timeZone: string, nowMs: number) => {
	const epochMs = parseWarehouseDateTime(startTime)
	if (Number.isNaN(epochMs)) return null
	return Typography(h, { numeric: true }).children(
		Timestamp(h, {
			value: epochMs,
			timeZone,
			nowMs,
			withMilliseconds: true,
			className: "text-foreground",
		}),
		" · ",
		RelativeTime(h, { value: epochMs, nowMs, timeZone }),
	)
}

export type AnatomyInput<M> = Readonly<{
	trace: LoadedTrace
	hasError: boolean
	timeZone: string
	nowMs: number
	onCopyTraceId: M
}>

const sharesCache = new WeakMap<ReadonlyArray<SpanNodeData>, ReadonlyArray<ServiceShare>>()

/** Each service's share of the trace's wall clock, worked out once per tree. */
export const serviceSharesOf = (rootSpans: ReadonlyArray<SpanNodeData>): ReadonlyArray<ServiceShare> => {
	const cached = sharesCache.get(rootSpans)
	if (cached !== undefined) return cached
	const shares = computeServiceShares(rootSpans)
	sharesCache.set(rootSpans, shares)
	return shares
}

export const AnatomyStrip = <M>(h: Html.H<M>, input: AnatomyInput<M>) => {
	const { trace } = input
	const root = trace.rootSpan
	const shares = serviceSharesOf(trace.data.rootSpans)
	const resource = root?.resourceAttributes ?? {}
	const deploymentEnv = resource["deployment.environment.name"] || resource["deployment.environment"]
	const commitSha = resource["vcs.ref.head.revision"]
	const httpStatusCode = Option.getOrUndefined(
		Option.map(
			Option.fromUndefinedOr(root),
			(root) =>
				getHttpInfo({
					spanName: root.spanName,
					spanAttributes: { ...root.spanAttributes },
					spanKind: root.spanKind,
				})?.statusCode,
		),
	)
	return h.div.class("shrink-0 space-y-2").children(
		HStack(h, {
			align: "baseline",
			justify: "between",
			wrap: true,
			className: "gap-x-6 gap-y-1",
		}).children(
			StatFigure(h, {
				value: formatDuration(trace.data.totalDurationMs),
				unit: `${countLabel(trace.data.spans.length, "span")} · ${countLabel(shares.length, "service")}`,
				className: "min-w-0",
			}),
			HStack(h, {
				align: "center",
				wrap: true,
				shrink: true,
				className: "gap-x-3 gap-y-1 text-xs text-muted-foreground",
			}).children(
				StartedAt(h, trace.traceStartTime, input.timeZone, input.nowMs),
				HStack(h, {
					as: "span",
					gap: "1.5",
					align: "center",
					className: cn(
						"font-medium",
						input.hasError ? "text-severity-error" : "text-severity-info",
					),
				}).children(
					StatusDot(h, { tone: input.hasError ? "crit" : "ok" }),
					input.hasError ? "Error" : "OK",
				),
				httpStatusCode !== undefined &&
					httpStatusCode !== null &&
					h.span
						.class(
							cn(
								typographyClass({ weight: "medium", mono: true }),
								httpStatusTextClass(httpStatusCode),
							),
						)
						.children("HTTP ", String(httpStatusCode)),
				deploymentEnv !== undefined &&
					deploymentEnv !== "" &&
					h.span
						.class(deploymentEnv === "production" ? "text-severity-warn" : "text-chart-p50")
						.children(deploymentEnv),
				commitSha !== undefined &&
					commitSha !== "" &&
					Pressable(h, {
						className:
							"cursor-pointer font-mono text-xs text-muted-foreground hover:text-foreground active:text-foreground",
					})
						.attrs({ "data-slot": "hover-card-trigger" })
						.children(shortId(commitSha, "sha")),
				TraceIdBadge(h, trace.data.traceId, {
					size: "default",
					className: "text-xs max-w-[10rem]",
					onCopy: input.onCopyTraceId,
				}),
			),
		),
		ServiceSpectrumBar(h, shares),
		HStack(h, { align: "center", wrap: true, className: "gap-x-4 gap-y-1" }).children(
			Arr.map(shares, (share) =>
				ServiceLabel(h, { serviceName: share.serviceName, dot: "sm", size: "xs", truncate: "none" }, [
					Typography(h, { size: "3xs", tone: "muted", numeric: true }).children(
						formatPercent(Num.divideUnsafe(share.percent, 100)),
					),
				]),
			),
		),
	)
}

// --- findings ------------------------------------------------------------------------------------

const errorsCache = new WeakMap<ReadonlyArray<SpanNodeData>, TraceErrors>()

/** The trace's failed spans and their likely origin, worked out once per tree. */
export const traceErrors = (rootSpans: ReadonlyArray<SpanNodeData>): TraceErrors => {
	const cached = errorsCache.get(rootSpans)
	if (cached !== undefined) return cached
	const errors = collectTraceErrors(toSpanNodes(rootSpans))
	errorsCache.set(rootSpans, errors)
	return errors
}

/** The failure up front: where the trace most likely broke and why, one click from its span. */
export const ErrorCallout = <M>(
	h: Html.H<M>,
	errors: TraceErrors,
	selectedSpanId: string | undefined,
	onViewSpan: (spanId: string) => M,
) => {
	const origin = errors.origin
	if (origin === undefined) return null
	const httpStatus = spanHttpStatus(origin)
	const reason =
		origin.statusMessage ||
		Option.getOrUndefined(
			Option.map(Option.fromUndefinedOr(httpStatus), (httpStatus) => `HTTP ${httpStatus}`),
		)
	return Alert(h, { variant: "crit", size: "sm", className: "shrink-0" }).children(
		Icon(h, "CircleXmarkIcon"),
		AlertTitle(h, "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5").children(
			Typography(h, { tone: "error" }).children(countLabel(errors.spans.length, "failed span")),
			errors.spans.length > 1 &&
				Typography(h, { tone: "muted", weight: "normal" }).children("likely origin"),
			ServiceLabel(
				h,
				{
					serviceName: origin.serviceName,
					dot: "sm",
					tone: "muted",
					weight: "normal",
					truncate: "none",
					className: "min-w-0",
				},
				[Typography(h, { mono: true, weight: "normal", truncate: true }).children(origin.spanName)],
			),
		),
		reason !== undefined &&
			reason !== "" &&
			AlertDescription(h, "min-w-0").children(
				h.p
					.attrs({
						class: "line-clamp-2 font-mono text-xs [overflow-wrap:anywhere]",
						title: reason,
					})
					.children(reason),
			),
		AlertAction(h).children(
			Button(h, { size: "sm", variant: "outline", isDisabled: selectedSpanId === origin.spanId }, [
				"View span",
			]).on("click", onViewSpan(origin.spanId)),
		),
	)
}

const ProductEventRow = <M>(h: Html.H<M>, event: ProductEvent, onPick: (spanId: string) => M) => {
	const person = event.userId || event.groupId || event.visitorId
	const content = [
		Typography(h, { weight: "medium" }).children(event.eventName),
		event.serviceName !== "" &&
			ServiceLabel(h, { serviceName: event.serviceName, tone: "muted", truncate: "none" }),
		person !== "" && Typography(h, { tone: "muted" }).children("· ", person),
		...Arr.map(Rec.toEntries(event.attributes), ([key, value]) =>
			Badge(h, { variant: "secondary", weight: "normal" }).children(key, ": ", value),
		),
	]
	const row = { wrap: true, className: "w-full gap-x-2 gap-y-1 px-3 py-2 text-left text-xs" }
	return event.spanId === ""
		? HStack(h, { ...row, as: "li" }).children(content)
		: h.li.children(
				Pressable(h, {
					className: `${hstackClass(row)} hover:bg-surface-sunken active:bg-surface-sunken focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring`,
				})
					.on("click", onPick(event.spanId))
					.children(content),
			)
}

/** The product events this trace produced; nothing while loading, on failure or when there are none. */
export const ProductEvents = <M>(
	h: Html.H<M>,
	events: ReadonlyArray<ProductEvent>,
	onPick: (spanId: string) => M,
) =>
	events.length === 0
		? null
		: Panel(h, { tone: "background" }).children(
				HStack(h, {
					gap: "2",
					align: "center",
					as: "header",
					className: "border-b px-3 py-2",
				}).children(
					Icon(h, "ChartBarTrendUpIcon", { className: "size-3.5 text-muted-foreground" }),
					HStack(h, { gap: "2.5", align: "baseline" }).children(
						Heading(h, { level: 2, variant: "subsection" }).children(
							"Product events",
							h.span
								.class("ml-2 text-xs text-muted-foreground tabular-nums")
								.children(String(events.length)),
						),
					),
				),
				DividedList(h, { as: "ul", bordered: false }).children(
					Arr.map(events, (event) => ProductEventRow(h, event, onPick)),
				),
			)

// --- states --------------------------------------------------------------------------------------

const LoadingRow = <M>(h: Html.H<M>) =>
	HStack(h, { gap: "2", align: "center", className: "border-b p-3" }).children(
		Skeleton(h, { className: "size-4" }),
		Skeleton(h, { className: "h-4 w-20" }),
		Skeleton(h, { className: "h-4 w-16" }),
		Skeleton(h, { className: "h-4 flex-1" }),
		Skeleton(h, { className: "h-2 w-32" }),
		Skeleton(h, { className: "h-4 w-16" }),
	)

export const DetailLoading = <M>(h: Html.H<M>) =>
	h.div.class("space-y-4").children(
		h.div
			.class("space-y-2")
			.children(
				Skeleton(h, { className: "h-8 w-32" }),
				SkeletonMeter(h),
				HStack(h, { gap: "4", align: "stretch" }).children(
					Skeleton(h, { className: "h-4 w-24" }),
					Skeleton(h, { className: "h-4 w-24" }),
					Skeleton(h, { className: "h-4 w-24" }),
				),
			),
		SkeletonList(h, {
			rows: 5,
			className: "gap-0 rounded-md border",
			renderRow: () => LoadingRow(h),
		}),
	)

export type NotFoundCopy = Readonly<{ title: string; description: string; hasRetentionLink?: boolean }>

export const TraceNotFound = <M>(h: Html.H<M>, traceId: string, backHref: string, copy: NotFoundCopy) =>
	ResourceNotFound(h, {
		title: copy.title,
		description: [
			VStack(h, { gap: "3", align: "center" }).children(
				TraceIdBadge(h, traceId),
				h.p.class("max-w-md").children(copy.description),
				copy.hasRetentionLink === true &&
					DocsLink(h, docsUrl("retention"), "How long traces are kept"),
			),
		],
		back: { href: backHref, label: "Back to Traces" },
	})
