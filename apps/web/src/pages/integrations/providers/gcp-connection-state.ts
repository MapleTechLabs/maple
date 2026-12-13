// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * What a Google Cloud connection needs said about it, as `view-gcp-connection`: its issues worst
 * first, each capability's state in a few words, and its feature switches. A failure reads in the
 * API's own words (`gcp-message`).
 */
import { NOTE_LIST } from "../../infra-integrations/model/gcp/integration/gcp-classes"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, String as Str } from "effect"
import {
	GCP_LOG_STATUS,
	GCP_METRICS_STATUS,
	type GcpCapability,
	gcpCollectLock,
	gcpLogState,
	gcpMessageParts,
	gcpMetricsState,
	gcpNothingSeen,
	gcpPendingChanges,
	gcpRunAsked,
	gcpScriptNeeded,
	gcpSetupRunning,
} from "../../infra-integrations/model/gcp/connector-state"
import {
	CAPABILITIES,
	CAPABILITY_IDS,
} from "../../infra-integrations/model/gcp/integration/gcp-configure-copy"
import type { FeatureNote } from "../../../kit/feature-list"
import { AppRoute, hrefOf } from "../../../route"
import type { FeatureRow } from "../../../kit/FeatureList"
import { RelativeTime } from "../../../kit/RelativeTime"
import { Button } from "@maple/views/kit/Button"
import { GcpCommand, GCP_LINK } from "./gcp-parts"
import { GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>

export type ConnectionInputs = Readonly<{
	nowMs: number
	timeZone: string
	canManage: boolean
	metricsAvailable: boolean
}>

/** A connection's "Set up again", "Reconnect" or "Apply changes": the wizard at its run step. */
export const RunScriptButton = (h: H, connector: V2GcpConnector, label: string) =>
	Button(h, { size: "sm" }, [label]).on("click", Msg.ClickedConfigure({ id: connector.id, stage: "apply" }))

type LogState = ReturnType<typeof gcpLogState>
type MetricsState = ReturnType<typeof gcpMetricsState>

export type Issue = Readonly<{
	key: string
	tone: "crit" | "warn" | "info"
	title: string
	body?: ReadonlyArray<View.Content<Msg> | string> | undefined
	action?: View.Content<Msg> | undefined
}>

const RETRIES = "Maple retries every 5 minutes. If this lasts an hour, write to support@maple.dev."

const BILLING_PAGE = "Settings, Billing"
const LINK_PATTERN = new RegExp(`(https://[^\\s)]*[^\\s).,]|${BILLING_PAGE})`)

const Linked = (h: H, text: string): ReadonlyArray<View.Content<Msg> | string> =>
	Arr.map(Str.split(LINK_PATTERN)(text), (part, index) =>
		Num.remainder(index, 2) === 0
			? part
			: part === BILLING_PAGE
				? h.a
						.attrs({
							class: GCP_LINK,
							href: hrefOf(AppRoute.Settings({ search: { tab: "billing" } })),
						})
						.children(part)
				: h.a
						.attrs({
							class: cn(GCP_LINK, "whitespace-nowrap"),
							href: part,
							rel: "noreferrer",
							target: "_blank",
						})
						.children(
							Str.startsWith("https://console.cloud.google.com/")(part)
								? "Google Cloud console"
								: part,
							h.span.class("whitespace-nowrap").children(
								"⁠",
								Icon(h, "ExternalLinkIcon", {
									size: 12,
									className: "ml-1 inline align-[-1px]",
								}),
							),
						),
	)

/** A failure in the API's own words, laid out to be scanned (`gcp-message`). */
export const GcpMessageText = (h: H, text: string) => {
	const { headline, body, answer } = gcpMessageParts(text)
	return VStack(h, { gap: "1", className: "[overflow-wrap:anywhere]" }).children(
		h.p.class("font-medium text-pretty text-foreground").children(...Linked(h, headline)),
		body.length === 1 &&
			Typography(h, { tone: "muted", as: "p", className: "text-pretty" }).children(
				...Linked(h, body[0] ?? ""),
			),
		body.length > 1 &&
			h.ul
				.class(NOTE_LIST)
				.children(...Arr.map(body, (sentence) => h.li.children(...Linked(h, sentence)))),
		answer !== null && Typography(h, { size: "2xs", tone: "subtle", as: "p" }).children(answer),
	)
}

/** What a connection needs said about it, worst first; empty when it is healthy. */
export const connectionIssues = (
	h: H,
	connector: V2GcpConnector,
	log: LogState,
	metrics: MetricsState,
	inputs: ConnectionInputs,
): ReadonlyArray<Issue> => {
	const { nowMs, canManage } = inputs
	const needed = gcpScriptNeeded(connector, nowMs)
	const repairs = needed === null ? gcpRunAsked(connector, nowMs)[0] : undefined
	const rerun = (capability: GcpCapability) =>
		repairs === capability && canManage ? RunScriptButton(h, connector, "Set up again") : undefined
	const cleanedUp = connector.applied_logs_enabled === false && connector.applied_metrics_enabled === false
	const issues: Array<Issue> = []
	if (log.kind === "failing")
		issues.push({
			key: "logs-failing",
			tone: "crit",
			title: "Log forwarding is failing",
			body: [GcpMessageText(h, log.error)],
			action: rerun("logs"),
		})
	if (metrics.kind === "failing")
		issues.push({
			key: "metrics-failing",
			tone: "crit",
			title: "Metrics can't be read",
			body: [GcpMessageText(h, metrics.error)],
			action: rerun("metrics"),
		})
	if (needed !== null) {
		const lines =
			needed === "setup-pending"
				? [
						gcpNothingSeen(connector)
							? "Maple hasn't confirmed any of the setup yet. Finish it with the script, in the console or as code."
							: "Part of the setup isn't confirmed yet. A script run continues where it stopped; a setup in the console or as code is confirmed by its first data.",
					]
				: gcpPendingChanges(connector, nowMs)
		issues.push({
			key: "script",
			tone: "warn",
			title: needed === "setup-pending" ? "Setup pending" : "Changes not applied in Google Cloud",
			body: [
				lines.length === 1
					? h.p.children(lines[0] ?? "")
					: h.ul.class("list-disc pl-4").children(...Arr.map(lines, (line) => h.li.children(line))),
				...(canManage && needed === "changes-pending" && cleanedUp
					? [h.p.children("To remove the connection instead, choose Disconnect in its menu.")]
					: []),
			],
			// Intended: a viewer who may not manage gets no run button (Foldkit drew it for everyone).
			action: canManage
				? RunScriptButton(h, connector, needed === "setup-pending" ? "Reconnect" : "Apply changes")
				: undefined,
		})
	}
	if (metrics.kind === "incomplete")
		issues.push({
			key: "metrics-incomplete",
			tone: "warn",
			title: "Metrics are incomplete",
			body: [GcpMessageText(h, metrics.error)],
			action: rerun("metrics"),
		})
	if (metrics.kind === "stalled")
		issues.push({
			key: "metrics-stalled",
			tone: "warn",
			title: "No metrics in 30 minutes",
			body: [RETRIES],
		})
	if (log.kind === "waiting" && log.overdue)
		issues.push({
			key: "logs-overdue",
			tone: "warn",
			title: "No log entry in 20 minutes",
			body: [
				"Nothing that passes the filter was logged, or the sink can't publish. Write a test entry. If it isn't here within a minute, run the setup script again.",
			],
			action: GcpCommand(
				h,
				`test-${connector.id}`,
				`gcloud logging write maple-test "hello from Maple" --project=${connector.project_id}`,
			),
		})
	if (metrics.kind === "waiting" && metrics.overdue)
		issues.push({
			key: "metrics-overdue",
			tone: "warn",
			title: "No metrics have arrived yet",
			body: [RETRIES],
		})
	if (metrics.kind === "receiving" && metrics.resourcesError !== null)
		issues.push({
			key: "resources",
			tone: "warn",
			title: "Resource list incomplete",
			body: [GcpMessageText(h, metrics.resourcesError)],
		})
	if (issues.length > 0) return issues
	if (gcpSetupRunning(connector, nowMs))
		return [
			{
				key: "running",
				tone: "info",
				title: "Setup in progress",
				body: ["Logs and metrics start once it is complete."],
			},
		]
	if (log.kind === "waiting" || metrics.kind === "waiting")
		return [
			{
				key: "waiting",
				tone: "info",
				title: "Waiting for the first data",
				body: [
					log.kind === "waiting"
						? "Google Cloud usually starts sending within 10 minutes. Logs written before then aren't forwarded."
						: "The first metrics arrive within about 10 minutes.",
				],
			},
		]
	return []
}

/** Where a switched capability stands in Google Cloud, when the setup has not caught up with it. */
const featureNote = (state: LogState | MetricsState): FeatureNote | undefined => {
	if (state.kind === "off")
		return state.stillSetUp ? { _tag: "Pending", text: "Still in Google Cloud" } : undefined
	if (state.kind === "setup-pending") return { _tag: "Pending", text: "Not set up" }
	if (state.kind === "setup-running") return { _tag: "Pending", text: "Setup running" }
	return undefined
}

/** Logs, metrics and security findings as switches: a flip opens Edit data with it drafted. */
export const connectionFeatureRows = (
	connector: V2GcpConnector,
	log: LogState,
	metrics: MetricsState,
	inputs: ConnectionInputs,
): ReadonlyArray<FeatureRow<Msg>> =>
	Arr.map(CAPABILITY_IDS, (capability) => {
		const { spec, flag } = CAPABILITIES[capability]
		// No run or read reports on security findings, so its switch carries no note.
		const note =
			capability === "security" ? undefined : featureNote(capability === "logs" ? log : metrics)
		return {
			spec,
			isChecked: connector[flag],
			isDisabled:
				!inputs.canManage || gcpCollectLock(connector, capability, inputs.metricsAvailable) !== null,
			onToggle: Msg.ToggledFeature({ id: connector.id, capability }),
			...(note !== undefined && { note }),
		}
	})

/** A capability's state in a word or two, with when it last delivered. */
export const signalText = (
	h: H,
	nowMs: number,
	timeZone: string,
	capability: GcpCapability,
	log: LogState,
	metrics: MetricsState,
): Readonly<{ tone: Tone; text: View.Content<Msg> | string }> => {
	const ago = (value: string, prefix?: string) =>
		RelativeTime(h, { value, nowMs, timeZone, ...(prefix !== undefined && { prefix }) })
	if (capability === "logs") {
		switch (log.kind) {
			case "off":
				return { tone: "neutral", text: "Off" }
			case "failing":
				return {
					tone: "crit",
					text:
						log.lastLogReceivedAt === null
							? "Rejected"
							: ago(log.lastLogReceivedAt, "Rejected · last entry"),
				}
			case "setup-pending":
			case "setup-running":
				return { tone: "neutral", text: GCP_LOG_STATUS[log.kind].label }
			case "waiting":
				return log.overdue
					? { tone: "warn", text: "No entries in 20 minutes" }
					: { tone: "neutral", text: "No entries yet" }
			case "idle":
				return {
					tone: "neutral",
					text: ago(log.lastLogReceivedAt, "Nothing in 24 hours · last entry"),
				}
			case "receiving":
				return { tone: "ok", text: ago(log.lastLogReceivedAt, "Last entry") }
		}
	}
	switch (metrics.kind) {
		case "off":
			return { tone: "neutral", text: "Off" }
		case "setup-pending":
		case "setup-running":
			return { tone: "neutral", text: GCP_METRICS_STATUS[metrics.kind].label }
		case "waiting":
			return { tone: metrics.overdue ? "warn" : "neutral", text: "No reads yet" }
		case "failing":
			return {
				tone: "crit",
				text:
					metrics.lastMetricsReceivedAt === null
						? "Can't be read"
						: ago(metrics.lastMetricsReceivedAt, "Can't be read · last read"),
			}
		case "incomplete":
		case "stalled":
			return {
				tone: "warn",
				text: ago(
					metrics.lastMetricsReceivedAt,
					`${GCP_METRICS_STATUS[metrics.kind].label} · last read`,
				),
			}
		case "receiving":
			return { tone: "ok", text: ago(metrics.lastMetricsReceivedAt, "Last read") }
	}
}
