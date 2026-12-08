// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Local service detail page's header, stat cards, top operations and profile sections. */
import type { Html } from "effect/ui/html"
import { errorRateClass } from "@maple/ui/lib/error-rate"
import { formatDuration, formatErrorRate, formatNumber } from "@maple/ui/lib/format"
import { latencyToneClass } from "@maple/ui/lib/latency-tone"
import { nonZeroOr } from "@maple/ui/lib/number"
import { cn } from "@maple/ui/lib/utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import {
	ProfileFlamegraph,
	profileSummary,
	TopFunctionsTable,
} from "@maple/views/kit/profiles/ProfileFlamegraph"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import {
	NumericTableCell,
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { ErrorRateValue, LatencyValue } from "@maple/views/kit/Values"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { LinkRow, RowLink } from "../../kit/RowLink"
import { RefreshButton, TimeRangeSelect } from "../../kit/Toolbar"
import type { ServiceCatalogEntry } from "../services/fetch"
import { type LocalServiceDetailModel, LocalServiceDetailMessage, tracesHref } from "./def"
import type { OperationRow, ServiceProfile } from "./fetch"

type H = Html.H<LocalServiceDetailMessage>
export type Read<A> = AsyncResult.AsyncResult<A, LoadFailure>

export const awaitingFirst = (result: AsyncResult.AsyncResult<unknown, unknown>) =>
	AsyncResult.isInitial(result) || (result.waiting && Option.isNone(AsyncResult.value(result)))

/** A read's failure while it holds no data. */
export const failureOf = <A>(result: Read<A>) =>
	AsyncResult.isFailure(result) && Option.isNone(AsyncResult.value(result))
		? Option.some(Option.getOrElse(AsyncResult.error(result), () => toLoadFailure(result.cause)))
		: Option.none()

export const DetailHeader = (
	h: H,
	options: Readonly<{
		serviceName: string
		backLabel: string
		environments: ReadonlyArray<string>
		range: string
		isRefreshing: boolean
		hasNewData: boolean
	}>,
) =>
	HStack(h, {
		align: "center",
		wrap: true,
		className: "shrink-0 gap-x-3 gap-y-2 border-b px-4 py-2",
	}).children(
		Button(h, { variant: "ghost", size: "sm", className: "gap-1.5" }, [
			Icon(h, "ArrowLeftIcon"),
			options.backLabel,
		]).on("click", LocalServiceDetailMessage.ClickedBack()),
		ServiceLabel(h, { serviceName: options.serviceName, size: "sm", weight: "medium" }),
		...Arr.map(options.environments, (environment) =>
			Badge(h, { variant: "outline", size: "xs", className: "px-1.5" })
				.key(environment)
				.children(environment),
		),
		HStack(h, { gap: "2", className: "ml-auto" }).children(
			LinkButton(
				h,
				{ variant: "outline", size: "sm", href: tracesHref(options.serviceName, options.range) },
				["View traces"],
			),
			RefreshButton(h, {
				isSpinning: options.isRefreshing,
				hasNewData: options.hasNewData,
				onRefresh: LocalServiceDetailMessage.ClickedRefresh(),
			}),
			TimeRangeSelect(h, options.range, (range) => LocalServiceDetailMessage.ChangedRange({ range })),
		),
	)

/** `valueClassName` comes after `danger`, so the latency ramp wins. */
const StatCard = (h: H, label: string, value: string, isDanger = false, valueClassName?: string) =>
	h.div.class("rounded-md border bg-card px-3 py-2").children(
		Eyebrow(h, { as: "div" }, [label]),
		Typography(h, {
			as: "div",
			size: "lg",
			weight: "semibold",
			numeric: true,
			className: cn(isDanger && "text-severity-error", valueClassName),
		}).children(value),
	)

export const StatCards = (h: H, stats: ServiceCatalogEntry) =>
	h.section
		.class("grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6")
		.children(
			StatCard(h, "Spans", formatNumber(stats.spanCount)),
			StatCard(h, "Errors", formatNumber(stats.errorCount), stats.errorCount > 0),
			StatCard(
				h,
				"Error rate",
				formatErrorRate(stats.errorRate),
				false,
				errorRateClass(stats.errorRate, { neutral: "" }),
			),
			StatCard(
				h,
				"p50",
				formatDuration(stats.p50LatencyMs),
				false,
				latencyToneClass(stats.p50LatencyMs, "p50"),
			),
			StatCard(
				h,
				"p95",
				formatDuration(stats.p95LatencyMs),
				false,
				latencyToneClass(stats.p95LatencyMs, "p95"),
			),
			StatCard(
				h,
				"p99",
				formatDuration(stats.p99LatencyMs),
				false,
				latencyToneClass(stats.p99LatencyMs, "p99"),
			),
		)

const HEADERS = ["Spans", "Errors", "Error rate", "Avg", "p50", "p95"]

const OperationTableRow = (h: H, serviceName: string, range: string, op: OperationRow) =>
	LinkRow(h).children(
		TableCell(h, "max-w-96 truncate font-mono text-xs").children(
			RowLink(h, {
				href: tracesHref(serviceName, range, op.spanName),
				label: `Traces with ${op.spanName}`,
			}).children(op.spanName),
		),
		NumericTableCell(h).children(formatNumber(nonZeroOr(op.estimatedSpanCount, op.spanCount))),
		NumericTableCell(h, cn(op.errorCount > 0 && "text-severity-error")).children(
			formatNumber(nonZeroOr(op.estimatedErrorCount, op.errorCount)),
		),
		NumericTableCell(h).children(ErrorRateValue(h, { rate: op.errorRate })),
		TableCell(h, "text-right").children(LatencyValue(h, { ms: op.avgDurationMs, scale: "avg" })),
		TableCell(h, "text-right").children(LatencyValue(h, { ms: op.p50DurationMs, scale: "p50" })),
		TableCell(h, "text-right").children(LatencyValue(h, { ms: op.p95DurationMs, scale: "p95" })),
	)

const OperationsBody = (
	h: H,
	operations: Read<ReadonlyArray<OperationRow>>,
	serviceName: string,
	range: string,
) => {
	if (awaitingFirst(operations))
		return HStack(h, {
			align: "center",
			justify: "center",
			className: "h-24 rounded-md border",
		}).children(Spinner(h))
	const failure = failureOf(operations)
	if (Option.isSome(failure))
		return ErrorState(h, {
			failure: failure.value,
			title: "Couldn't load operations",
			onRetry: LocalServiceDetailMessage.ClickedRetry({ slot: "operations" }),
		})
	const rows = Option.getOrElse(AsyncResult.value(operations), () => [])
	if (rows.length === 0)
		return HStack(h, {
			justify: "center",
			className: cn("h-24 rounded-md border", typographyClass({ size: "sm", tone: "muted" })),
		}).children("No operations recorded in this window")
	return h.div
		.class("rounded-md border")
		.children(
			Table(h).children(
				TableHeader(h).children(
					TableRow(h).children(
						TableHead(h, ["Operation"]),
						...Arr.map(HEADERS, (header) => TableHead(h, [header], "text-right")),
					),
				),
				TableBody(h).children(Arr.map(rows, (op) => OperationTableRow(h, serviceName, range, op))),
			),
		)
}

export const TopOperations = (
	h: H,
	operations: Read<ReadonlyArray<OperationRow>>,
	serviceName: string,
	range: string,
) =>
	h.section
		.class("space-y-2")
		.children(
			Heading(h, { level: 3, variant: "subsection" }).children("Top operations"),
			OperationsBody(h, operations, serviceName, range),
		)

const TOP_FUNCTIONS = 15

const LoadedProfile = (
	h: H,
	model: LocalServiceDetailModel,
	profile: NonNullable<ServiceProfile>,
	profileKey: string,
) => {
	const input = { stacks: profile.stacks, totalValue: profile.totalValue }
	return h.section.class("space-y-3").children(
		HStack(h, { align: "baseline", justify: "between", gap: "3" }).children(
			Heading(h, { level: 3, variant: "subsection" }).children(`Profile: ${profile.sampleType}`),
			Typography(h, { size: "xs", tone: "muted", numeric: true }).children(profileSummary(profile)),
		),
		ProfileFlamegraph(h, {
			key: "service-profile",
			props: {
				id: "service-profile",
				input,
				unit: profile.sampleUnit,
				scope: model.profileScope,
				profileKey,
			},
			onEmit: {
				RequestedScope: ({ scope }) => LocalServiceDetailMessage.PickedProfileScope({ scope }),
			},
		}),
		Heading(h, { level: 3, variant: "subsection" }).children("Top functions"),
		TopFunctionsTable(h, input, {
			unit: profile.sampleUnit,
			limit: TOP_FUNCTIONS,
			scope: model.profileScope,
		}),
	)
}

/** Nothing while the service has no profiles: the page reads as it did before profiling. */
export const ServiceProfileSection = (
	h: H,
	model: LocalServiceDetailModel,
	profile: Read<ServiceProfile>,
	profileKey: string,
) => {
	const failure = failureOf(profile)
	if (Option.isSome(failure))
		return [
			ErrorState(h, {
				failure: failure.value,
				title: "Couldn't load the profile",
				onRetry: LocalServiceDetailMessage.ClickedRetry({ slot: "profile" }),
			}),
		]
	const loaded = Option.getOrNull(AsyncResult.value(profile))
	return loaded === null ? [] : [LoadedProfile(h, model, loaded, profileKey)]
}
