// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The selected target's panel, as `page/integrations/view-prometheus-details`: header and actions,
 * the error diagnosis, scheduled scrape, target facts and check history.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { V2ScrapeTarget, V2ScrapeTargetCheck } from "@maple/domain/http/v2"
import { EMPTY_VALUE, formatDuration, formatNumber } from "@maple/ui/lib/format"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, type ButtonOptions } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Panel } from "@maple/views/kit/Panel"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import * as AsyncData from "@maple/views/data/async-data"
import { diagnoseScrapeError } from "../model/scrape-error-diagnosis"
import { GatedControl } from "../../../kit/GatedControl"
import { RelativeTime } from "../../../kit/RelativeTime"
import { keyedOf } from "../statuses"
import type { PrometheusCardProps, PrometheusQueries } from "./prometheus"
import { hostnameOf, PrometheusCardMessage as Msg, type PrometheusCardModel } from "./prometheus-model"
import { AUTH_TYPE_LABELS, labelEntries, statusFromChecks, toneBadge } from "./prometheus-status"

type H = Html.H<Msg>
type Props = PrometheusCardProps

const durationOf = (value: number | null) =>
	value === null ? EMPTY_VALUE : formatDuration(Num.multiply(value, 1000))
const countOf = (value: number | null) => (value === null ? EMPTY_VALUE : formatNumber(Num.round(value, 0)))

const metricBox = (h: H, label: string, value: string) =>
	Panel(h, { tone: "background", className: "px-3 py-2" }).children(
		Eyebrow(h, { as: "div" }, [label]),
		h.div.class("mt-1 font-mono text-sm").children(value),
	)

const sectionTitle = (h: H, iconName: "PulseIcon" | "ExternalLinkIcon" | "HistoryIcon", text: string) =>
	Eyebrow(h, { variant: "label", className: hstackClass({ gap: "2" }), as: "div" }, [
		Icon(h, iconName, { size: 14 }),
		text,
	])

const checkRow = (h: H, props: Props, check: V2ScrapeTargetCheck) =>
	TableRow(h).children(
		TableCell(h, "max-w-0 min-w-[100px] pl-3").children(
			Typography(h, { mono: true, truncate: true, as: "div" }).children(
				Timestamp(h, { value: check.timestamp, timeZone: props.timeZone, nowMs: props.nowMs }),
			),
			check.message !== null &&
				check.message !== "" &&
				h.div
					.attrs({
						"data-base-ui-tooltip-trigger": "",
						class: "text-muted-foreground mt-0.5 cursor-default truncate",
						"data-slot": "tooltip-trigger",
						tabindex: "0",
						...tooltipTrigger(check.message),
					})
					.children(check.message),
		),
		TableCell(h).children(
			HStack(h, { gap: "1.5", as: "span" }).children(
				check.success
					? Icon(h, "CircleCheckIcon", { size: 12, className: "text-severity-info" })
					: Icon(h, "CircleXmarkIcon", { size: 12, className: "text-severity-error" }),
				h.span.children(check.success ? "up" : "down"),
			),
		),
		TableCell(h, "font-mono").children(durationOf(check.duration_seconds)),
		TableCell(h, "pr-3 font-mono").children(countOf(check.samples_scraped)),
	)

const checksRows = (h: H, props: Props, checks: ReadonlyArray<V2ScrapeTargetCheck>) =>
	checks.length === 0
		? EmptyMessage(h, { bordered: true, fill: "well", size: "xs", className: "px-3 py-6" }).children(
				"The first scrape runs shortly after you save. Use Test to check the endpoint now.",
			)
		: Panel(h, { tone: "background" }).children(
				Table(h, { size: "sm" }).children(
					TableHeader(h).children(
						TableRow(h).children(
							TableHead(h, ["Time"], "w-full pl-3"),
							TableHead(h, ["State"], "w-16"),
							TableHead(h, ["Duration"], "w-16"),
							TableHead(h, ["Samples"], "w-20 pr-3"),
						),
					),
					TableBody(h).children(Arr.map(checks, (check) => checkRow(h, props, check))),
				),
			)

const checksTable = (h: H, props: Props, data: ChecksData, checks: ReadonlyArray<V2ScrapeTargetCheck>) =>
	AsyncData.isFailure(data) || AsyncData.isStale(data)
		? ErrorState(h, { failure: data.error, title: "Couldn't load scheduled checks", variant: "row" })
		: AsyncData.isSuccess(data) || AsyncData.isRefreshing(data)
			? checksRows(h, props, checks)
			: SkeletonList(h, { rows: 3, gap: "2" })

type ChecksData = ReturnType<typeof keyedOf<ReadonlyArray<V2ScrapeTargetCheck>>>["data"]

/** A write behind `scrape_targets:manage`: it sends `message` only while enabled. */
const action = (
	h: H,
	props: Props,
	options: Omit<ButtonOptions, "isDisabled"> & Readonly<{ isDisabled?: boolean }>,
	children: ReadonlyArray<View.Content<Msg> | string>,
	message: Msg,
) =>
	GatedControl(h, props, "scrape_targets:manage", (isLocked) => {
		const isDisabled = (options.isDisabled ?? false) || isLocked
		const button = Button(h, { ...options, isDisabled }, children)
		return isDisabled ? button : button.on("click", message)
	})

const header = (
	h: H,
	props: Props,
	model: PrometheusCardModel,
	target: V2ScrapeTarget,
	status: ReturnType<typeof statusFromChecks>,
) => {
	const isManaged = target.managed_by !== null
	return h.div.class("space-y-3 border-b p-4").children(
		HStack(h, { gap: "3", align: "start", justify: "between" }).children(
			h.div
				.class("min-w-0")
				.children(
					HStack(h, { gap: "2" }).children(
						StatusDot(h, { tone: status.tone, size: "lg" }),
						Heading(h, { level: 3, variant: "section", className: "truncate" })
							.attr("title", target.name)
							.children(target.name),
					),
					h.p
						.class("text-muted-foreground mt-1 line-clamp-2 break-all font-mono text-xs")
						.attr("title", target.url)
						.children(target.url),
				),
			Badge(h, { variant: toneBadge(status.tone) }).children(status.label),
		),
		// Every write here, a test probe included, needs `scrape_targets:manage`.
		HStack(h, { gap: "2", wrap: true }).children(
			action(
				h,
				props,
				{ variant: "outline", size: "sm", isLoading: model.probing.includes(target.id) },
				[Icon(h, "BoltIcon"), "Test"],
				Msg.ClickedProbe({ id: target.id }),
			),
			action(
				h,
				props,
				{ variant: "outline", size: "sm", isDisabled: isManaged },
				[Icon(h, "PencilIcon"), "Edit"],
				Msg.ClickedEditTarget({ id: target.id }),
			),
			action(
				h,
				props,
				{ variant: "ghost", size: "sm", isDisabled: model.toggling.includes(target.id) },
				[target.enabled ? "Disable" : "Enable"],
				Msg.ClickedToggleTarget({ id: target.id }),
			),
			action(
				h,
				props,
				{ variant: "destructive-ghost", size: "sm", isDisabled: isManaged },
				[Icon(h, "TrashIcon"), "Delete scrape target"],
				Msg.ClickedDeleteTarget({ id: target.id }),
			),
		),
	)
}

const diagnosisAlert = (h: H, failureMessage: string | null, target: V2ScrapeTarget) => {
	const diagnosis = diagnoseScrapeError(failureMessage, target.target_type)
	return (
		diagnosis !== null &&
		Alert(h, { variant: diagnosis.severity }).children(
			Icon(h, "CircleWarningIcon", { size: 16 }),
			AlertTitle(h).children(diagnosis.title),
			AlertDescription(h).children(
				h.p.children(diagnosis.summary),
				h.div
					.class("space-y-1")
					.children(
						Typography(h, { tone: "foreground", weight: "medium", as: "p" }).children(
							"How to fix",
						),
						h.ul
							.class("list-disc space-y-0.5 pl-4")
							.children(Arr.map(diagnosis.fixes, (fix) => h.li.children(fix))),
					),
				failureMessage !== null &&
					failureMessage !== "" &&
					Typography(h, { size: "2xs", tone: "subtle", mono: true, as: "p" }).children(
						failureMessage,
					),
			),
		)
	)
}

const targetFacts = (h: H, props: Props, target: V2ScrapeTarget) => {
	const date = (value: string) => Timestamp(h, { value, timeZone: props.timeZone, nowMs: props.nowMs })
	const labels = labelEntries(target.labels_json)
	return h.section
		.class("space-y-2")
		.children(
			sectionTitle(h, "ExternalLinkIcon", "Target"),
			KeyValueList(h, { divided: true, className: "rounded-md border bg-surface-well px-3" }).children(
				KeyValue(h, { label: "Service" }, [target.service_name ?? target.name]),
				KeyValue(h, { label: "Instance" }, [hostnameOf(target.url)]),
				KeyValue(h, { label: "Auth" }, [AUTH_TYPE_LABELS[target.auth_type]]),
				KeyValue(h, { label: "Target ID", mono: true }, [target.id]),
				KeyValue(h, { label: "Created" }, [date(target.created_at)]),
				KeyValue(h, { label: "Updated" }, [date(target.updated_at)]),
			),
			labels.length > 0 &&
				HStack(h, { gap: "1.5", align: "stretch", wrap: true, className: "pt-1" }).children(
					Arr.map(labels, ([key, value]) =>
						Badge(h, { variant: "outline", className: "max-w-full" }).children(
							Typography(h, { mono: true, truncate: true }).children(key, "=", value),
						),
					),
				),
		)
}

/** The selected target's header, diagnosis, scheduled scrape, target and history. */
export const targetDetails = (
	h: H,
	props: Props,
	model: PrometheusCardModel,
	target: V2ScrapeTarget,
	queries: PrometheusQueries,
) => {
	const data: ChecksData = keyedOf(queries.checks).data
	const checks = AsyncData.isSuccess(data) || AsyncData.isRefreshing(data) ? data.data : []
	const latest = checks[0] ?? null
	const status = statusFromChecks(
		target,
		latest,
		AsyncData.isIdle(data) || AsyncData.isLoading(data),
		AsyncData.isFailure(data) || AsyncData.isStale(data),
	)
	const failureMessage = latest !== null && !latest.success ? latest.message : target.last_scrape_error
	return Panel(h).children(
		header(h, props, model, target, status),
		h.div.class("space-y-5 p-4").children(
			diagnosisAlert(h, failureMessage, target),
			h.section
				.class("space-y-2")
				.children(
					sectionTitle(h, "PulseIcon", "Scheduled scrape"),
					h.div
						.class("grid grid-cols-2 gap-2 text-xs")
						.children(
							metricBox(h, "Interval", `${target.scrape_interval_seconds}s`),
							metricBox(
								h,
								"Duration",
								latest === null ? EMPTY_VALUE : durationOf(latest.duration_seconds),
							),
							metricBox(
								h,
								"Samples",
								latest === null ? EMPTY_VALUE : countOf(latest.samples_scraped),
							),
							metricBox(
								h,
								"Post relabel",
								latest === null
									? EMPTY_VALUE
									: countOf(latest.samples_post_metric_relabeling),
							),
						),
				),
			targetFacts(h, props, target),
			h.section.class("space-y-2").children(
				HStack(h, { gap: "3", justify: "between" }).children(
					sectionTitle(h, "HistoryIcon", "Check history"),
					latest !== null &&
						RelativeTime(h, {
							value: latest.timestamp,
							nowMs: props.nowMs,
							timeZone: props.timeZone,
							prefix: "Latest",
							className: typographyClass({ size: "xs", tone: "muted" }),
						}),
				),
				checksTable(h, props, data, checks),
			),
		),
	)
}
