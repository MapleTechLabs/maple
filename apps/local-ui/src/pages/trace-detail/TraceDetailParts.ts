// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local trace detail page's title, anatomy strip, loading and not-found states. */
import type { Html } from "effect/ui/html"
import { countLabel, formatDuration, formatPercent } from "@maple/ui/lib/format"
import { getHttpInfo, httpStatusTextClass } from "@maple/ui/lib/http"
import { cn } from "@maple/ui/lib/utils"
import { HttpSpanLabel } from "@maple/views/kit/HttpSpanLabel"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatFigure } from "@maple/views/kit/StatFigure"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { TraceIdBadge } from "@maple/views/kit/TraceBadges"
import { ServiceSpectrumBar } from "@maple/views/kit/traces/ServiceSpectrumBar"
import { Typography } from "@maple/views/kit/Typography"
import { computeServiceShares, type ServiceShare } from "@maple/views/traces/service-shares"
import type { SpanNodeData, TraceData } from "@maple/views/traces/trace-data"
import { isErrorSpan } from "@maple/views/traces/trace-errors"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr, Option } from "effect"
import { EmptyNotice } from "../../kit/Placeholders"

/** An Error status, or an HTTP status in the critical band, anywhere in the trace (as on web). */
export const traceHasError = (trace: TraceData): boolean => Arr.some(trace.spans, isErrorSpan)

/** The first real root: an orphan's synthetic "missing" parent can sort ahead of it. */
export const rootSpanOf = (trace: TraceData): SpanNodeData | undefined =>
	Option.getOrElse(
		Arr.findFirst(trace.rootSpans, (span) => span.isMissing !== true),
		() => trace.rootSpans[0],
	)

const httpInfoOf = (span: SpanNodeData) =>
	getHttpInfo({
		spanName: span.spanName,
		spanAttributes: { ...span.spanAttributes },
		spanKind: span.spanKind,
	})

/** The page title: the root span, as an HTTP label when it is one. */
export const Title = <M>(h: Html.H<M>, trace: TraceData | undefined) => {
	const root = Option.getOrUndefined(Option.map(Option.fromUndefinedOr(trace), rootSpanOf))
	if (root === undefined) return []
	const http = httpInfoOf(root)
	return http !== null && http !== undefined
		? [
				HttpSpanLabel(h, {
					spanName: root.spanName,
					spanAttributes: root.spanAttributes,
					spanKind: root.spanKind,
					className: "min-w-0 gap-3",
				}),
			]
		: [
				Typography(h, { truncate: true, className: "block" })
					.attr("title", root.spanName)
					.children(root.spanName),
			]
}

const ShareChip = <M>(h: Html.H<M>, share: ServiceShare) =>
	ServiceLabel(h, { serviceName: share.serviceName, dot: "sm", size: "xs", truncate: "none" }, [
		Typography(h, { size: "3xs", tone: "muted", numeric: true }).children(
			formatPercent(Num.divideUnsafe(share.percent, 100)),
		),
	])

/** The trace's vital signs as Local shows them: duration, the per-service share, metadata (no start time). */
export const AnatomyStrip = <M>(h: Html.H<M>, trace: TraceData) => {
	const root = rootSpanOf(trace)
	const shares = computeServiceShares(trace.rootSpans)
	const hasError = traceHasError(trace)
	const httpStatusCode = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(root), (root) => httpInfoOf(root)?.statusCode),
	)
	const resource = root?.resourceAttributes ?? {}
	const deploymentEnv = resource["deployment.environment.name"] || resource["deployment.environment"]
	return h.div.class("shrink-0 space-y-2").children(
		HStack(h, {
			align: "baseline",
			justify: "between",
			wrap: true,
			className: "gap-x-6 gap-y-1",
		}).children(
			StatFigure(h, {
				value: formatDuration(trace.totalDurationMs),
				unit: `${countLabel(trace.spans.length, "span")} · ${countLabel(shares.length, "service")}`,
				className: "min-w-0",
			}),
			HStack(h, {
				wrap: true,
				shrink: true,
				className: cn("gap-x-3 gap-y-1", typographyClass({ size: "xs", tone: "muted" })),
			}).children(
				HStack(h, {
					as: "span",
					gap: "1.5",
					className: cn(
						typographyClass({ weight: "medium" }),
						hasError ? "text-severity-error" : "text-severity-info",
					),
				}).children(StatusDot(h, { tone: hasError ? "crit" : "ok" }), hasError ? "Error" : "OK"),
				httpStatusCode !== undefined &&
					httpStatusCode !== null &&
					h.span
						.class(cn("font-mono font-medium", httpStatusTextClass(httpStatusCode)))
						.children("HTTP ", String(httpStatusCode)),
				deploymentEnv !== undefined &&
					deploymentEnv !== "" &&
					h.span
						.class(deploymentEnv === "production" ? "text-severity-warn" : "text-chart-p50")
						.children(deploymentEnv),
				TraceIdBadge(h, trace.traceId, { size: "default", className: "text-xs max-w-[10rem]" }),
			),
		),
		ServiceSpectrumBar(h, shares),
		HStack(h, { wrap: true, className: "gap-x-4 gap-y-1" }).children(
			Arr.map(shares, (share) => ShareChip(h, share)),
		),
	)
}

/** Shaped like the loaded page (strip, spectrum bar, waterfall rows). */
export const TraceDetailLoading = <M>(h: Html.H<M>) =>
	h.div.class("space-y-4 p-4").children(
		h.div
			.class("space-y-2")
			.children(
				Skeleton(h, { className: "h-8 w-32" }),
				Skeleton(h, { className: "h-1.5 w-full rounded-full" }),
				HStack(h, { gap: "4", align: "stretch" }).children(
					Skeleton(h, { className: "h-4 w-24" }),
					Skeleton(h, { className: "h-4 w-24" }),
					Skeleton(h, { className: "h-4 w-24" }),
				),
			),
		SkeletonList(h, {
			rows: 8,
			gap: "0",
			className: "rounded-md border",
			renderRow: () =>
				HStack(h, { gap: "2", align: "center", className: "border-b p-3" }).children(
					Skeleton(h, { className: "size-4" }),
					Skeleton(h, { className: "h-4 w-20" }),
					Skeleton(h, { className: "h-4 w-16" }),
					Skeleton(h, { className: "h-4 flex-1" }),
					Skeleton(h, { className: "h-2 w-32" }),
					Skeleton(h, { className: "h-4 w-16" }),
				),
		}),
	)

/** No spans for this id: outside retention, or not arrived yet. */
export const TraceNotFound = <M>(h: Html.H<M>, traceId: string) =>
	EmptyNotice(h, {
		title: "Trace not found",
		hint: "It may be outside the store's retention, or its spans have not arrived yet.",
		action: TraceIdBadge(h, traceId, { size: "default", className: "text-xs" }),
	})
