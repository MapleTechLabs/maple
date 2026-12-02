// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Maple's view of a setup as it happens, as `view-gcp-configure-status`: a row per capability set up
 * or removed, ticked as the script reports or, without it, as data arrives; and the finished setup.
 */
import { NOTE_LIST } from "../../../../page/infra-integrations/gcp/integration/gcp-classes"
import type { Html } from "@effect/ui/html"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { cn } from "@maple/ui/lib/utils"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr } from "effect"
import {
	GCP_LOG_STATUS,
	GCP_METRICS_STATUS,
	gcpLogState,
	gcpMetricsState,
	gcpSetupRunning,
} from "../../../../page/infra-integrations/gcp/connector-state"
import {
	CAPABILITIES,
	CAPABILITY_IDS,
	DOCS,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import type {
	ApplyOpened,
	SetupMethod,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import { ExternalLink, SMALL } from "./gcp-parts"
import { GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>
type RowState = "pending" | "running" | "done"

const RowMarker = (h: H, state: RowState) =>
	state === "done"
		? Icon(h, "CircleCheckIcon", { size: 14, className: "text-severity-info" })
		: state === "running"
			? Spinner(h, "size-3.5 text-muted-foreground")
			: h.span.attrs({
					"aria-hidden": "true",
					class: "size-3.5 rounded-full border border-dashed border-foreground-subtle",
				})

const OverdueHelp = (h: H) =>
	VStack(h, { gap: "2", className: "pl-6 text-xs/5" }).children(
		VStack(h, {
			gap: "1.5",
			as: "ul",
			className: NOTE_LIST,
		}).children(
			h.li.children(
				Typography(h, { tone: "foreground", weight: "medium" }).children("Stopped with an error?"),
				" Fix what it names and paste it again. It continues where it stopped.",
			),
			h.li.children(
				Typography(h, { tone: "foreground", weight: "medium" }).children("Wrong ID?"),
				" Disconnect this connection and connect the right one. An ID can't be changed.",
			),
		),
		h.p.children(ExternalLink(h, `${DOCS}#troubleshooting`, "Troubleshooting")),
	)

/** How a setup without the script is confirmed: by the first data, as no run reports it. */
const CONFIRMED_BY = {
	logs: { done: "Confirmed: logs arrive", waiting: "Confirmed by the first log Maple receives" },
	metrics: {
		done: "Confirmed: metrics are read",
		waiting: "Confirmed by the first metrics read, within 5 minutes",
	},
	security: { done: "Confirmed: findings are read", waiting: "Confirmed by the first findings check" },
} as const

export const RunStatus = (
	h: H,
	connector: V2GcpConnector,
	options: Readonly<{ opened: ApplyOpened; overdue: boolean; nowMs: number; method: SetupMethod }>,
) => {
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
	return h.div
		.attrs({
			role: "status",
			class: cn(
				// On a phone a long error would squeeze the steps above out of view: it scrolls instead.
				"flex max-h-[40svh] shrink-0 flex-col gap-3 overflow-y-auto border-t px-6 py-4 sm:max-h-none",
				overdue && "bg-severity-warn-a1",
			),
		})
		.children(
			HStack(h, { gap: "2.5" }).children(
				overdue
					? Icon(h, "AlertWarningIcon", { size: 14, className: "shrink-0 text-severity-warn" })
					: done === rows.length
						? Icon(h, "CircleCheckIcon", { size: 14, className: "shrink-0 text-severity-info" })
						: Spinner(h, "size-3.5 shrink-0 text-severity-debug"),
				h.p
					.class(
						cn(
							typographyClass({ size: "sm", weight: "medium" }),
							overdue && "text-severity-warn",
						),
					)
					.children(
						!byScript
							? done === rows.length
								? "Confirmed by the first data"
								: "Waiting for Google Cloud"
							: overdue
								? "No report from the script yet"
								: reporting
									? "The script is reporting back"
									: "Waiting for the script to report back",
					),
				h.span
					.class("ml-auto shrink-0 font-mono text-xs text-muted-foreground")
					.children(
						reporting
							? `${done} of ${rows.length} ${byScript ? "done" : "confirmed"}`
							: "updates on its own",
					),
			),
			overdue
				? OverdueHelp(h)
				: VStack(h, { gap: "1.5", as: "ul", className: "pl-6" }).children(
						...Arr.map(rows, (row) =>
							h.li
								.class(
									"grid grid-cols-[auto_1fr] items-center gap-x-2.5 text-xs/5 sm:grid-cols-[auto_10rem_1fr]",
								)
								.children(
									RowMarker(h, row.state),
									Typography(h, { tone: "foreground" }).children(row.title),
									h.span
										.class(
											cn(
												"col-start-2 text-pretty sm:col-start-auto",
												row.error === null
													? "text-muted-foreground"
													: "text-severity-error",
											),
										)
										.children(row.detail),
								),
						),
					),
		)
}

/** The run confirmed: what each capability is doing now, so the first data is seen landing. */
export const Applied = (h: H, connector: V2GcpConnector, nowMs: number) => {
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
	return VStack(h, { gap: "5", align: "center", className: "py-2 text-center" }).children(
		HStack(h, {
			align: "center",
			justify: "center",
			as: "span",
			className: "size-12 rounded-full bg-severity-info-a2 text-severity-info",
		}).children(Icon(h, "CheckIcon", { size: 20 })),
		VStack(h, { gap: "1" }).children(
			Heading(h, { level: 3, variant: "subsection" }).children(
				"Google Cloud matches this configuration",
			),
			h.p.class(SMALL).children("The script finished. Data shows up in Maple on its own."),
		),
		DividedList(h, { as: "ul", className: "w-full text-left" }).children(
			...Arr.map(rows, (row) =>
				HStack(h, { gap: "3", align: "center", as: "li", className: "px-4 py-2.5" }).children(
					h.span.class("w-16 shrink-0 text-sm font-medium").children(row.title),
					h.span
						.class("min-w-0 flex-1 text-xs/5 text-muted-foreground")
						.children(...(row.detail === null ? [] : [row.detail])),
					HStack(h, {
						gap: "1.5",
						align: "center",
						as: "span",
						className: "shrink-0 text-xs/5",
					}).children(StatusDot(h, { tone: row.status.tone }), row.status.label),
				),
			),
		),
	)
}
