import type { V2GcpConnector } from "@maple/domain/http/v2"
import { NOTE_LIST } from "./gcp-classes"
import { cn } from "@maple/ui/lib/utils"
import {
	GCP_LOG_STATUS,
	GCP_METRICS_STATUS,
	gcpLogState,
	gcpMetricsState,
	gcpSetupRunning,
} from "../connector-state"
import type { Html, HtmlBuilder } from "foldkit/html"
import { heading } from "@maple/views/ui/heading"
import { icon } from "@maple/views/ui/icon"
import { spinner } from "@maple/views/ui/spinner"
import { statusDot } from "@maple/views/ui/status-dot"
import { CAPABILITIES, CAPABILITY_IDS, DOCS } from "./gcp-configure-copy"
import type { ApplyOpened, SetupMethod } from "./gcp-configure-schema"
import type { Message } from "../../../integrations/message"
import { externalLink } from "./view-gcp-configure-parts"
import { SMALL } from "./view-gcp-parts"
import { typography, typographyClass } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { Array as Arr } from "effect"
import { dividedList } from "@maple/views/ui/rule"

type H = HtmlBuilder<Message>
type RowState = "pending" | "running" | "done"

const rowMarker = (h: H, state: RowState): Html =>
	state === "done"
		? icon(h, "CircleCheckIcon", { size: 14, className: "text-severity-info" })
		: state === "running"
			? spinner(h, "size-3.5 text-muted-foreground")
			: h.span([
					h.AriaHidden(true),
					h.Class("size-3.5 rounded-full border border-dashed border-foreground-subtle"),
				])

const overdueHelp = (h: H): Html =>
	vstack(h, { gap: "2", className: "pl-6 text-xs/5" }, [
		vstack(h, { gap: "1.5", as: "ul", className: NOTE_LIST }, [
			h.li(
				[],
				[
					typography(h, { tone: "foreground", weight: "medium" }, ["Stopped with an error?"]),
					" Fix what it names and paste it again. It continues where it stopped.",
				],
			),
			h.li(
				[],
				[
					typography(h, { tone: "foreground", weight: "medium" }, ["Wrong ID?"]),
					" Disconnect this connection and connect the right one. An ID can't be changed.",
				],
			),
		]),
		h.p([], [externalLink(h, `${DOCS}#troubleshooting`, "Troubleshooting")]),
	])

/** How a setup without the script is confirmed: by the first data, as no run reports it. */
const CONFIRMED_BY = {
	logs: { done: "Confirmed: logs arrive", waiting: "Confirmed by the first log Maple receives" },
	metrics: {
		done: "Confirmed: metrics are read",
		waiting: "Confirmed by the first metrics read, within 5 minutes",
	},
	security: {
		done: "Confirmed: findings are read",
		waiting: "Confirmed by the first findings check",
	},
} as const

/** A row per capability set up or removed, ticked as the script reports or, without it, as data arrives. */
export const runStatus = (
	h: H,
	connector: V2GcpConnector,
	options: Readonly<{ opened: ApplyOpened; overdue: boolean; nowMs: number; method: SetupMethod }>,
): Html => {
	const byScript = options.method === "script"
	const overdue = options.overdue && byScript
	// A row ticks on a report made since the step opened, not on what an earlier run left in place.
	const reported = connector.setup_reported_at !== options.opened.seen
	const running = gcpSetupRunning(connector, options.nowMs)
	const metricsState = gcpMetricsState(connector, options.nowMs)
	const rows = Arr.flatMap(CAPABILITY_IDS, (capability) => {
		const { title, flag, run } = CAPABILITIES[capability]
		const wanted = connector[flag]
		// No run reports on security findings on its own: a run reported since the step opened stands in.
		const applied =
			capability === "logs"
				? connector.applied_logs_enabled
				: capability === "metrics"
					? connector.applied_metrics_enabled
					: reported && byScript
						? wanted
						: null
		if (!wanted && applied !== true) return []
		const confirmed = applied === wanted
		const state: RowState =
			confirmed && (reported || !byScript) ? "done" : running || !byScript ? "running" : "pending"
		// The poller's failure, once past the grant's grace: what a setup without the script can be told.
		const error =
			!byScript && capability === "metrics" && metricsState.kind === "failing"
				? metricsState.error
				: null
		const detail = byScript
			? wanted
				? run.on
				: run.off
			: !wanted
				? "Waiting for you to confirm the removal"
				: (error ?? CONFIRMED_BY[capability][confirmed ? "done" : "waiting"])
		return [{ capability, title, detail, state, error }]
	})
	const done = Arr.filter(rows, (row) => row.state === "done").length
	const reporting = done > 0 || running
	return h.div(
		[
			h.Role("status"),
			h.Class(
				cn(
					// On a phone a long error would squeeze the steps above out of view: it scrolls instead.
					"flex max-h-[40svh] shrink-0 flex-col gap-3 overflow-y-auto border-t px-6 py-4 sm:max-h-none",
					overdue && "bg-severity-warn-a1",
				),
			),
		],
		[
			hstack(h, { gap: "2.5" }, [
				overdue
					? icon(h, "AlertWarningIcon", { size: 14, className: "shrink-0 text-severity-warn" })
					: done === rows.length
						? icon(h, "CircleCheckIcon", {
								size: 14,
								className: "shrink-0 text-severity-info",
							})
						: spinner(h, "size-3.5 shrink-0 text-severity-debug"),
				h.p(
					[
						h.Class(
							cn(
								typographyClass({ size: "sm", weight: "medium" }),
								overdue && "text-severity-warn",
							),
						),
					],
					[
						!byScript
							? done === rows.length
								? "Confirmed by the first data"
								: "Waiting for Google Cloud"
							: overdue
								? "No report from the script yet"
								: reporting
									? "The script is reporting back"
									: "Waiting for the script to report back",
					],
				),
				h.span(
					[h.Class("ml-auto shrink-0 font-mono text-xs text-muted-foreground")],
					[
						reporting
							? `${done} of ${rows.length} ${byScript ? "done" : "confirmed"}`
							: "updates on its own",
					],
				),
			]),
			overdue
				? overdueHelp(h)
				: vstack(
						h,
						{ gap: "1.5", as: "ul", className: "pl-6" },
						Arr.map(rows, (row) =>
							h.li(
								[
									h.Class(
										"grid grid-cols-[auto_1fr] items-center gap-x-2.5 text-xs/5 sm:grid-cols-[auto_10rem_1fr]",
									),
								],
								[
									rowMarker(h, row.state),
									typography(h, { tone: "foreground" }, [row.title]),
									h.span(
										[
											h.Class(
												cn(
													"col-start-2 text-pretty sm:col-start-auto",
													row.error === null
														? "text-muted-foreground"
														: "text-severity-error",
												),
											),
										],
										[row.detail],
									),
								],
							),
						),
					),
		],
	)
}

/** The run confirmed: what each capability is doing now, so the first data is seen landing. */
export const applied = (h: H, connector: V2GcpConnector, created: boolean, nowMs: number): Html => {
	const log = gcpLogState(connector, nowMs)
	const metrics = gcpMetricsState(connector, nowMs)
	const rows = [
		...(log.kind === "off"
			? []
			: [
					{
						title: "Logs",
						status: GCP_LOG_STATUS[log.kind],
						detail: log.kind === "waiting" ? "First entries within about 10 minutes" : null,
					},
				]),
		...(metrics.kind === "off"
			? []
			: [
					{
						title: "Metrics",
						status: GCP_METRICS_STATUS[metrics.kind],
						detail: metrics.kind === "waiting" ? "First read within about 10 minutes" : null,
					},
				]),
	]
	return vstack(h, { gap: "5", align: "center", className: "py-2 text-center" }, [
		hstack(
			h,
			{
				align: "center",
				justify: "center",
				as: "span",
				className: "size-12 rounded-full bg-severity-info-a2 text-severity-info",
			},
			[icon(h, "CheckIcon", { size: 20 })],
		),
		vstack(h, { gap: "1" }, [
			heading(
				h,
				{ level: 3, variant: "subsection" },
				created
					? [typography(h, { mono: true }, [connector.scope_id]), " is connected"]
					: ["Google Cloud matches this configuration"],
			),
			h.p([h.Class(SMALL)], ["The script finished. Data shows up in Maple on its own."]),
		]),
		dividedList(
			h,
			{ as: "ul", className: "w-full text-left" },
			Arr.map(rows, (row) =>
				hstack(h, { gap: "3", align: "center", as: "li", className: "px-4 py-2.5" }, [
					h.span([h.Class("w-16 shrink-0 text-sm font-medium")], [row.title]),
					h.span(
						[h.Class("min-w-0 flex-1 text-xs/5 text-muted-foreground")],
						row.detail === null ? [] : [row.detail],
					),
					hstack(h, { gap: "1.5", align: "center", as: "span", className: "shrink-0 text-xs/5" }, [
						statusDot(h, { tone: row.status.tone }),
						row.status.label,
					]),
				]),
			),
		),
	])
}
