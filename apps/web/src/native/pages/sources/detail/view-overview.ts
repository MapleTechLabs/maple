// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Overview tab (Effect UI), as the Foldkit source page's `view-overview`. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2Source, V2SourceUsage } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import type { PullSourcePlatform } from "@maple/primitives"
import { formatNumber } from "@maple/ui/lib/format"
import * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { BarChart } from "@maple/views/kit/charts/BarChart"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { EmptyValue } from "@maple/views/kit/Values"
import { Array as Arr, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { usageRows, usageTotals } from "../../../../page/sources/detail/derive"
import { platformMeta } from "../../../../page/sources/kit/platforms"
import {
	hasToken,
	integrationPlatformOf,
	MODE_LABELS,
	rateLimitLabel,
	signalsSummary,
	sourceHref,
	viaLabel,
} from "../../../../page/sources/kit/shared"
import { sourceStatusLabel } from "../../../../page/sources/kit/status"
import { volumeSize } from "../../../../page/sources/kit/volume"
import { RelativeTime } from "../../../kit/RelativeTime"
import { StatRail, StatRailItem } from "../../../kit/StatRail"
import { SourceDetailMessage as Msg } from "./messages"
import { PausedLabel } from "./parts"

type H = Html.H<Msg>
type Children = ReadonlyArray<View.Content<Msg> | string>
type Usage = AsyncResult.AsyncResult<V2SourceUsage, LoadFailure>

export type OverviewInputs = Readonly<{
	source: V2Source
	usage: Usage
	/** The viewer's grants, `null` until they answer (the Edit rules link waits for them). */
	grants: ReadonlyArray<Policy.Permission> | null
	timeZone: string
	nowMs: number
	chart: Chart.Model
	/** The chart's theme once the chart host has loaded; `null` draws its frame alone. */
	theme: ThemeColors | null
}>

const ConfigRow = (h: H, label: string, children: Children) =>
	HStack(h, {
		gap: "4",
		align: "stretch",
		className: "border-t px-4 py-3 text-sm first:border-t-0",
	}).children(
		h.span.class("text-muted-foreground w-44 shrink-0").children(label),
		h.div.class("min-w-0 flex-1").children(...children),
	)

const Notices = (h: H, inputs: OverviewInputs) => {
	const { source, timeZone, nowMs } = inputs
	return [
		source.status === "paused" &&
			Alert(h, { variant: "warn" }).children(
				AlertTitle(h).children(...PausedLabel(h, source, timeZone)),
				AlertDescription(h, "text-xs").children(
					integrationPlatformOf(source) === null
						? "Senders still get 200 OK, so nothing retries. Data sent now is dropped and not billed."
						: "Maple keeps collecting so nothing backs up, but what it collects now is dropped and not billed.",
				),
			),
		source.status === "expired" &&
			source.expires_at !== null &&
			Alert(h, {}).children(
				AlertTitle(h).children(
					"Expired ",
					RelativeTime(h, { value: source.expires_at, nowMs, timeZone }),
				),
				AlertDescription(h, "text-xs").children(
					"Senders are rejected with 401. Set a new expiry in Settings to accept it again.",
				),
			),
		source.health.problem !== null &&
			source.status !== "paused" &&
			source.status !== "expired" &&
			// A healthy source with a problem still receives data; its integration reports the rest.
			Alert(h, {
				variant:
					source.health.status === "stale" || source.health.status === "healthy" ? "warn" : "crit",
				role: "alert",
			}).children(
				AlertTitle(h).children(
					source.health.status === "healthy"
						? "Receiving, with an integration problem"
						: sourceStatusLabel(source.health.status),
				),
				AlertDescription(h, "text-xs").children(source.health.problem),
			),
	]
}

const USAGE_CHART_ID = "source-usage-chart"

const VolumePanel = (h: H, inputs: OverviewInputs) => {
	const usage = inputs.usage
	const body = AsyncResult.isSuccess(usage)
		? usage.value.buckets.length === 0
			? EmptyMessage(h).children("Nothing stored from this source in the last 24 hours")
			: h.div.class("h-48 w-full").children(
					inputs.theme === null
						? null
						: BarChart(h, {
								model: inputs.chart,
								onMessage: (message) => Msg.GotChartMessage({ message }),
								chartId: USAGE_CHART_ID,
								data: usageRows(usage.value),
								theme: inputs.theme,
								timeZone: inputs.timeZone,
								nowMs: inputs.nowMs,
								stacked: true,
								legend: "visible",
								className: "h-full w-full",
							}),
				)
		: AsyncResult.isFailure(usage)
			? EmptyMessage(h).children("Volume is unavailable right now")
			: Skeleton(h, { className: "h-48 w-full" })
	return Panel(h, { padded: true, className: "gap-3" }).children(
		Typography(h, { size: "sm", weight: "medium" }).children("Volume, last 24 hours"),
		body,
	)
}

/** What the source stored in the last 24 hours: the size and each signal's count. */
const VolumeRail = (h: H, usage: Usage) => {
	const isFailed = AsyncResult.isFailure(usage)
	const totals = AsyncResult.isSuccess(usage) ? usageTotals(usage.value) : null
	const figure = (read: (value: ReturnType<typeof usageTotals>) => string) =>
		totals !== null ? read(totals) : isFailed ? EmptyValue(h) : Skeleton(h, { className: "h-7 w-16" })
	return StatRail(h, { columns: 4, isBusy: totals === null && !isFailed }).children(
		StatRailItem(h, { eyebrow: "Stored, last 24 hours", value: figure(volumeSize), compact: true }),
		StatRailItem(h, {
			eyebrow: "Spans",
			value: figure((value) => formatNumber(value.spans)),
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Logs",
			value: figure((value) => formatNumber(value.logs)),
			compact: true,
		}),
		StatRailItem(h, {
			eyebrow: "Metric points",
			value: figure((value) => formatNumber(value.metrics)),
			compact: true,
		}),
	)
}

/** A summary panel's header: its title and a quiet link to the tab that edits what it shows. */
const SummaryHeader = (
	h: H,
	title: string,
	link: Readonly<{ label: string; href: string; lockedReason: string | null }> | null,
) =>
	PanelHeader(
		h,
		link === null
			? { title }
			: {
					title,
					action:
						link.lockedReason === null
							? Typography(h, { size: "xs" }).children(
									TextLink(h, { href: link.href, tone: "muted" }).children(link.label),
								)
							: LockedControl(
									h,
									link.lockedReason,
									Button(h, { variant: "link", size: "xs", isDisabled: true }, [
										link.label,
									]),
								),
				},
	)

/** The rules this source has set. One left at its default (every signal, no limit) is not a row. */
const RulesSummary = (h: H, inputs: OverviewInputs) => {
	const { source, nowMs, timeZone, grants } = inputs
	const rows = [
		...(source.allowed_signals === null
			? []
			: [ConfigRow(h, "Signals", [signalsSummary(source.allowed_signals)])]),
		...(source.rate_limit_rps === null
			? []
			: [ConfigRow(h, "Rate limit", [rateLimitLabel(source.rate_limit_rps)])]),
		...(source.expires_at === null
			? []
			: [ConfigRow(h, "Expires", [RelativeTime(h, { value: source.expires_at, nowMs, timeZone })])]),
		...(source.resource_attributes.length === 0
			? []
			: [
					ConfigRow(h, "Resource attributes", [
						h.div.class("space-y-1 font-mono text-xs").children(
							...Arr.map(source.resource_attributes, (attribute) =>
								HStack(h, { wrap: true, align: "stretch", className: "gap-x-3" })
									.key(attribute.key)
									.children(
										h.span
											.class("break-all")
											.children(attribute.key, " = ", attribute.value),
										Typography(h, { tone: "muted" }).children(
											Str.toLowerCase(MODE_LABELS[attribute.mode]),
										),
									),
							),
						),
					]),
				]),
	]
	return Panel(h).children(
		SummaryHeader(
			h,
			"Rules",
			grants === null
				? null
				: {
						label: "Edit rules",
						href: sourceHref(source, "settings"),
						lockedReason: Policy.can(grants, "sources:manage")
							? null
							: Policy.denialFor("sources:manage").message,
					},
		),
		...(rows.length === 0
			? [
					Typography(h, { size: "sm", tone: "muted", as: "p", className: "px-4 py-3" }).children(
						"None set. This source accepts every signal, with no rate limit and no expiry.",
					),
				]
			: rows),
	)
}

const SIGNAL_NAMES = [
	["spans", "Traces"],
	["logs", "Logs"],
	["metrics", "Metrics"],
] as const

/** The signals stored in the last 24 hours, read from the usage; `null` while it loads. */
const storedSignals = (usage: Usage): string | null => {
	if (AsyncResult.isFailure(usage)) return "Unavailable right now"
	if (!AsyncResult.isSuccess(usage)) return null
	const totals = usageTotals(usage.value)
	const names = Arr.map(
		Arr.filter(SIGNAL_NAMES, ([key]) => totals[key] > 0),
		([, label]) => label,
	)
	return names.length === 0 ? "None in the last 24 hours" : Arr.join(names, ", ")
}

const resourcesLabel = (source: V2Source): string | null => {
	const resources = source.health.resources
	if (resources === null) return null
	return resources.unhealthy === 0
		? String(resources.total)
		: `${resources.total} · ${resources.unhealthy} unhealthy`
}

/** What an integration source collects, where its rules table would be: Maple holds the settings. */
const CollectionSummary = (h: H, inputs: OverviewInputs, platform: PullSourcePlatform) => {
	const { source, nowMs, timeZone } = inputs
	const signals = storedSignals(inputs.usage)
	const resources = resourcesLabel(source)
	return Panel(h).children(
		SummaryHeader(h, "What Maple collects", {
			label: "Manage connection",
			href: sourceHref(source, "connection"),
			lockedReason: null,
		}),
		ConfigRow(h, "Connected", [
			`${viaLabel(platform)} · `,
			RelativeTime(h, { value: source.created_at, nowMs, timeZone }),
		]),
		ConfigRow(h, "Collects", [platformMeta(source.platform).description]),
		resources === null ? null : ConfigRow(h, "Resources", [resources]),
		ConfigRow(h, "Signals", [signals ?? Skeleton(h, { className: "h-4 w-32" })]),
	)
}

export const OverviewTab = (h: H, inputs: OverviewInputs) => {
	const integration = integrationPlatformOf(inputs.source)
	return VStack(h, { gap: "4" }).children(
		...Notices(h, inputs),
		VolumeRail(h, inputs.usage),
		VolumePanel(h, inputs),
		hasToken(inputs.source) ? RulesSummary(h, inputs) : null,
		integration === null ? null : CollectionSummary(h, inputs, integration),
	)
}
