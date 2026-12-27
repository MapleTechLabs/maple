/** The Checks table, the last check and setup facts, and a heartbeat's ping URL. */
import { MAPLE_SERVICES_NAMESPACE } from "@maple/domain/uptime"
import { countLabel } from "@maple/ui/lib/format"
import { refreshingClass } from "@maple/ui/lib/refreshing"
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { DividedList } from "@maple/views/kit/Rule"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { ServiceLabel } from "@maple/views/kit/ServiceLabel"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { formatAlertTimeNear } from "@maple/web-data/alerts/form-utils"
import { UPTIME_FAILED_CHECK_LIST_LIMIT } from "@maple/web-data/warehouse/uptime"
import { Array as Arr, Option, String as Str } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { traceHref, UPTIME_SERVICE, uptimeTracesHref } from "../../../kit/uptime/commands"
import {
	certificateSummary,
	formatEvery,
	formatMs,
	PROBE_LOCATION,
	type UptimeMonitor,
} from "../../../kit/uptime/derive"
import { UptimePanelBody } from "../../../kit/UptimeParts"
import { UptimeMonitorMessage as Msg } from "./messages"
import type { CheckStats } from "./stats"
import { Fact, FactNote, type H, timeLabel, type UptimeView, WINDOW_LABEL } from "./view-shared"

const CHECK_ROWS = 15

type CheckRow = Readonly<{
	at: string
	ok: boolean
	statusCode: number | null
	durationMs: number | null
	result: string
	traceId: string | null
}>

/** Newest first: the last check carries the status, error and trace; the rest only pass or fail. */
const checkRows = (monitor: UptimeMonitor): ReadonlyArray<CheckRow> => {
	const last = monitor.state.last_check
	const recent = [...monitor.state.recent].reverse()
	return Arr.map(recent.slice(0, CHECK_ROWS), (check): CheckRow =>
		last !== null && last.at === check.at
			? {
					at: last.at,
					ok: last.ok,
					statusCode: last.status_code,
					durationMs: last.duration_ms,
					result: last.ok ? "" : (last.error ?? ""),
					traceId: last.trace_id,
				}
			: {
					at: check.at,
					ok: check.ok,
					statusCode: null,
					durationMs: check.duration_ms,
					result: "",
					traceId: null,
				},
	)
}

/** The window's failed checks, newest first, from their spans. */
const failedRows = (stats: CheckStats): ReadonlyArray<CheckRow> =>
	Arr.map(stats.failedSamples, (sample): CheckRow => ({
		at: sample.at,
		ok: false,
		statusCode: sample.statusCode,
		durationMs: sample.durationMs,
		result: sample.error ?? "",
		traceId: sample.traceId,
	}))

// Below 560px of panel (a phone) the error takes a line of its own under the check, so the time,
// status, duration and trace still fit one row.
const CHECK_GRID =
	"grid grid-flow-row-dense grid-cols-[minmax(0,1fr)_56px_64px_72px] items-center gap-x-3 gap-y-1 @min-[560px]/checks:grid-cols-[130px_64px_90px_minmax(0,1fr)_80px]"
const CHECK_ERROR = "col-span-4 empty:hidden @min-[560px]/checks:col-span-1 @min-[560px]/checks:empty:block"

const CHECKS_FILTERS = [
	{ value: "all", label: "All" },
	{ value: "failed", label: "Failed" },
] as const

type ChecksBody =
	| Readonly<{ rows: ReadonlyArray<CheckRow>; timeOf: (iso: string) => string; note: string | null }>
	| Readonly<{ message: string }>

const checksBody = (v: UptimeView): ChecksBody => {
	if (v.model.checksFilter === "all") {
		const rows = checkRows(v.monitor)
		return rows.length === 0
			? { message: "No checks yet" }
			: {
					rows,
					timeOf: (iso) => formatAlertTimeNear(iso, v.timeZone, v.nowMs),
					note:
						v.monitor.state.recent.length > rows.length
							? `Newest ${countLabel(rows.length, "check")}`
							: null,
				}
	}
	if (v.stats._tag === "Failed") return { message: "The failed checks couldn't load." }
	if (v.stats._tag === "Loading") return { message: "Loading failed checks…" }
	const { stats } = v.stats
	if (stats.failedSamplesFailed) return { message: "The failed checks couldn't load." }
	const rows = failedRows(stats)
	return rows.length === 0
		? { message: `No failed checks in the ${WINDOW_LABEL[stats.window]}` }
		: {
				rows,
				timeOf: (iso) => timeLabel(stats.window, iso, v.timeZone),
				// Names the window the rows are from: a switched window keeps them until its own land.
				note: `${rows.length >= UPTIME_FAILED_CHECK_LIST_LIMIT ? "Newest " : ""}${countLabel(rows.length, "failed check")} in the ${WINDOW_LABEL[stats.window]}`,
			}
}

const RowView = (h: H, row: CheckRow, index: number, timeOf: (iso: string) => string) =>
	h.li
		.key(`${row.at}-${index}`)
		.class(cn(CHECK_GRID, "px-4 py-2 text-sm"))
		.children(
			Typography(h, { size: "xs", tone: "muted", numeric: true }).children(timeOf(row.at)),
			h.span
				.class(
					cn(
						typographyClass({ size: "xs", numeric: true }),
						row.ok ? TONE_TEXT.info : TONE_TEXT.crit,
					),
				)
				.children(row.statusCode === null ? (row.ok ? "Pass" : "Fail") : String(row.statusCode)),
			Typography(h, { size: "xs", numeric: true }).children(formatMs(row.durationMs)),
			h.span
				.attrs({
					class: cn(typographyClass({ size: "xs", truncate: true }), TONE_TEXT.crit, CHECK_ERROR),
					title: row.result,
				})
				.children(row.result),
			row.traceId === null
				? Typography(h, { size: "xs", tone: "muted", className: "text-right" }).children("–")
				: TextLink(h, {
						href: traceHref(row.traceId),
						isMono: true,
						weight: "normal",
						size: "xs",
						className: "text-right",
					}).children(`${Str.slice(0, 4)(row.traceId)}…${Str.slice(-4)(row.traceId)}`),
		)

export const ChecksPanel = (h: H, v: UptimeView) => {
	const body = checksBody(v)
	// Heartbeats record no check spans.
	const tracesLink =
		v.monitor.kind !== "heartbeat" &&
		TextLink(h, {
			href: uptimeTracesHref(v.monitor.id, v.model.window),
			tone: "primary",
			weight: "normal",
			size: "xs",
		})
			.attrs({
				title: `Each check is a span in the ${UPTIME_SERVICE} service, namespace ${MAPLE_SERVICES_NAMESPACE}.`,
			})
			.children("View all checks in Traces")
	return Panel(h, { className: "@container/checks" })
		.attr("aria-label", "Checks")
		.children(
			PanelHeader(h, {
				title: "Checks",
				action: HStack(h, { gap: "3", align: "center" }).children(
					tracesLink,
					// Heartbeats record no check spans, so only the recent pings list.
					v.monitor.kind !== "heartbeat" &&
						SegmentedSelect(h, {
							ariaLabel: "Show checks",
							size: "xs",
							value: v.model.checksFilter,
							onChange: (filter) => Msg.PickedChecksFilter({ filter }),
							options: CHECKS_FILTERS,
						}),
				),
			}),
			h.div
				.class(cn(CHECK_GRID, "border-y px-4 py-2"))
				.children(
					Eyebrow(h, {}, ["Time"]),
					Eyebrow(h, {}, ["Status"]),
					Eyebrow(h, {}, ["Duration"]),
					Eyebrow(h, { className: "hidden @min-[560px]/checks:block" }, ["Error"]),
					Eyebrow(h, { className: "text-right" }, ["Trace"]),
				),
			"message" in body
				? EmptyMessage(h).children(body.message)
				: h.div
						// A switched window keeps the previous failures until its own land, dimmed meanwhile.
						.class(v.model.checksFilter === "failed" ? refreshingClass(v.isStatsRefreshing) : "")
						.children(
							DividedList(h, { as: "ul", bordered: false }).children(
								Arr.map(body.rows, (row, index) => RowView(h, row, index, body.timeOf)),
							),
							body.note !== null &&
								ListFooter(h, {
									align: "start",
									className: "border-t",
									children: [h.span.children(body.note)],
								}),
						),
		)
}

/** "every 1d, 30m grace", or the cron line and its time zone. */
const heartbeatExpectation = (config: Extract<UptimeMonitor["config"], { type: "heartbeat" }>): string => {
	const schedule =
		config.schedule.type === "interval"
			? `every ${formatEvery(config.schedule.seconds)}`
			: `cron ${config.schedule.expression} (${config.schedule.timezone})`
	return `${schedule}, ${formatEvery(config.grace_seconds)} grace`
}

export const LastCheckPanel = (h: H, v: UptimeView) => {
	const { monitor } = v
	const certificate = certificateSummary(monitor, v.nowMs)
	const last = monitor.state.last_check
	const result =
		last === null
			? "No check yet"
			: last.status_code !== null
				? String(last.status_code)
				: last.ok
					? "Passed"
					: "Failed"
	const config = monitor.config
	return Panel(h, { className: "divide-y" }).children(
		PanelHeader(h, { title: "Last check" }),
		Fact(h, "Result", result, last !== null && !last.ok ? TONE_TEXT.crit : undefined),
		config.type !== "heartbeat" && Fact(h, "Duration", formatMs(last?.duration_ms ?? null)),
		certificate !== null &&
			Fact(
				h,
				"Certificate",
				certificate.text,
				certificate.tone === null ? undefined : TONE_TEXT[certificate.tone],
			),
		Fact(h, "Probe", config.type === "heartbeat" ? "Your job" : PROBE_LOCATION),
		config.type === "heartbeat"
			? Fact(h, "Expected", heartbeatExpectation(config))
			: Fact(
					h,
					"Down after",
					monitor.failures_to_down === 1
						? "1 failure"
						: `${monitor.failures_to_down} failures in a row`,
				),
		last !== null && !last.ok && last.error !== null && FactNote(h, last.error, TONE_TEXT.crit),
	)
}

export const SetupPanel = (h: H, v: UptimeView) => {
	const { monitor, destinations } = v
	const count = monitor.destination_ids.length
	// `null` until destinations sync: the count, rather than calling every one unavailable.
	const notifies =
		count === 0
			? "Nobody yet. The incident still opens in the inbox."
			: destinations === null
				? countLabel(count, "destination")
				: Arr.join(
						Arr.map(monitor.destination_ids, (id) =>
							Arr.findFirst(destinations, (row) => row.id === id).pipe(
								Option.flatMapNullishOr((found) => found.name),
								Option.getOrElse(() => "Unavailable destination"),
							),
						),
						", ",
					)
	const service = monitor.service_name
	return Panel(h, { className: "divide-y" }).children(
		PanelHeader(h, { title: "Setup" }),
		Fact(h, "Notifies", notifies, count === 0 ? "text-muted-foreground" : undefined),
		service === null
			? Fact(h, "Service", "None", "text-muted-foreground")
			: Fact(
					h,
					"Service",
					TextLink(h, {
						href: hrefOf(AppRoute.Service({ serviceName: service, search: {} })),
						tone: "primary",
						weight: "normal",
					}).children(ServiceLabel(h, { serviceName: service, tone: "primary" })),
				),
	)
}

/** The ping URL and the lines a job adds: success, failure, and a crontab entry. */
export const HeartbeatPanel = (h: H, pingUrl: string) => {
	const snippet = (id: string, label: string, value: string) =>
		CopyableField(h, { id: `uptime-snippet-${id}`, label, value })
	return Panel(h).children(
		PanelHeader(h, { title: "Ping URL" }),
		UptimePanelBody(h).children(
			h.p
				.class("mb-3 text-sm text-muted-foreground")
				.children(
					"Send a GET or POST here when the job succeeds. Add /fail to report a failure right away.",
				),
			VStack(h, { gap: "3" }).children(
				snippet("url", "Ping URL", pingUrl),
				snippet("success", "After the job succeeds", `curl -fsS -m 10 --retry 3 ${pingUrl}`),
				snippet("fail", "When the job fails", `curl -fsS -m 10 --retry 3 ${pingUrl}/fail`),
				snippet(
					"crontab",
					"Crontab",
					`0 2 * * * if /path/to/job.sh; then curl -fsS -m 10 --retry 3 ${pingUrl}; else curl -fsS -m 10 --retry 3 ${pingUrl}/fail; fi`,
				),
			),
		),
	)
}
