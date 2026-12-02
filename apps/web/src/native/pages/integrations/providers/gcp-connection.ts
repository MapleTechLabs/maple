// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One Google Cloud connection on the card, as `view-gcp-connection`: its name row, what needs saying
 * about it worst first, what each capability is doing, and its switches and menu.
 */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { countLabel } from "@maple/ui/lib/format"
import { TONE_TEXT, type Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Badge } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { Panel } from "@maple/views/kit/Panel"
import { RowActionsMenu } from "@maple/views/kit/RowActionsMenu"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { Typography } from "@maple/views/kit/Typography"
import { hstackClass } from "@maple/views/ui/stack.helpers"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import {
	GCP_SCOPE_NAMES,
	gcpLogState,
	gcpMetricsState,
	gcpScopeLabel,
} from "../../../../page/infra-integrations/gcp/connector-state"
import { gcpInfraHref, gcpLogsHref } from "../../../../page/infra-integrations/gcp/integration/update-gcp"
import { FeatureList } from "../../../kit/FeatureList"
import { RelativeTime } from "../../../kit/RelativeTime"
import {
	type ConnectionInputs,
	connectionFeatureRows,
	connectionIssues,
	type Issue,
	signalText,
} from "./gcp-connection-state"
import { GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>

/** Info issues are pending states (setup, first data), so their dot stays neutral, never healthy green. */
const dotTone = (tone: Issue["tone"] | "ok"): Tone => (tone === "info" ? "neutral" : tone)

const DotSlot = (h: H) =>
	HStack(h, { align: "center", justify: "center", as: "span", className: "h-5 w-3.5 shrink-0" })

/** `hasDot`: only a list of issues dots each one; a single issue's tone is the name row's dot. */
const IssueNote = (h: H, issue: Issue, hasDot: boolean) =>
	HStack(h, { gap: "2.5", align: "stretch" })
		.attr("role", issue.tone === "info" ? "note" : "status")
		.children(
			DotSlot(h).children(hasDot && StatusDot(h, { tone: dotTone(issue.tone), size: "lg" })),
			VStack(h, { gap: "1.5", shrink: true }).children(
				h.p.class("text-sm font-medium text-pretty").children(issue.title),
				issue.body !== undefined &&
					h.div
						.class("max-w-2xl text-xs/[18px] text-pretty text-muted-foreground")
						.children(...issue.body),
				issue.action !== undefined &&
					HStack(h, { align: "stretch", className: "pt-1" }).children(issue.action),
			),
		)

const SIGNAL_LINK = hstackClass({
	gap: "1",
	inline: true,
	className: typographyClass({ size: "xs", tone: "muted", hoverTone: "foreground" }),
})

const SignalView = (
	h: H,
	name: string,
	signal: Readonly<{ tone: Tone; text: View.Content<Msg> | string }>,
	link: Readonly<{ href: string; label: string }> | null,
) =>
	VStack(h, { gap: "1", shrink: true, grow: true, className: "px-4 py-3" }).children(
		Typography(h, { size: "xs", weight: "medium" }).children(name),
		h.span.class(cn("text-xs/[18px]", TONE_TEXT[signal.tone])).children(signal.text),
		link !== null &&
			h.div
				.class("pt-1")
				.children(
					h.a
						.attrs({ href: link.href, class: SIGNAL_LINK })
						.children(link.label, Icon(h, "ArrowRightIcon", { size: 12 })),
				),
	)

const Fact = (h: H, label: string, value: View.Content<Msg> | string) =>
	VStack(h, { gap: "0.5", className: "w-36 shrink-0" }).children(
		Typography(h, { size: "2xs", tone: "muted" }).children(label),
		Typography(h, { size: "xs", truncate: true }).children(value),
	)

const menuEntries = (canManage: boolean): ReadonlyArray<MenuEntry<Msg>> => [
	...(canManage ? [{ _tag: "Item", value: "configure", label: "Edit data" } as const] : []),
	{ _tag: "Item", value: "logs", label: "View logs" },
	{ _tag: "Item", value: "infra", label: "View infrastructure" },
	...(canManage
		? [
				{ _tag: "Separator" } as const,
				{
					_tag: "Item",
					value: "disconnect",
					label: "Disconnect",
					icon: "TrashIcon",
					variant: "destructive",
				} as const,
			]
		: []),
]

const isAction = (value: string): value is "configure" | "logs" | "infra" | "disconnect" =>
	value === "configure" || value === "logs" || value === "infra" || value === "disconnect"

export const GcpConnection = (h: H, connector: V2GcpConnector, inputs: ConnectionInputs) => {
	const { nowMs, timeZone } = inputs
	const label = gcpScopeLabel(connector)
	const log = gcpLogState(connector, nowMs)
	const metrics = gcpMetricsState(connector, nowMs)
	const issues = connectionIssues(h, connector, log, metrics, inputs)
	const lastLog = log.kind === "receiving" || log.kind === "idle" ? log.lastLogReceivedAt : null
	const lastRead = "lastMetricsReceivedAt" in metrics ? metrics.lastMetricsReceivedAt : null
	const projects =
		metrics.kind === "receiving" && metrics.projectCount !== null
			? countLabel(metrics.projectCount, "project")
			: null
	const collects = Arr.join(
		Arr.filter(
			[
				connector.logs_enabled ? "Logs" : null,
				connector.metrics_enabled ? "metrics" : null,
				connector.security_enabled ? "security findings" : null,
			],
			(part) => part !== null,
		),
		", ",
	)
	const subtitle = Arr.join(
		Arr.filter(
			[
				collects === "" ? "Collects nothing" : Str.capitalize(collects),
				projects,
				connector.scope_type === "project" ? null : `host ${connector.project_id}`,
			],
			(part) => part !== null,
		),
		" · ",
	)
	const menuId = `gcp-connection-menu-${connector.id}`
	const menu = RowActionsMenu(h, {
		key: menuId,
		id: menuId,
		label: `Actions for ${label}`,
		entries: menuEntries(inputs.canManage),
		onEmit: (event) =>
			event._tag === "SelectedItem" && isAction(event.value)
				? Msg.PickedConnectionAction({ id: connector.id, action: event.value })
				: undefined,
	})
	const ago = (value: string) => RelativeTime(h, { value, nowMs, timeZone })
	// The same row in every state: dot, name and kind, subtitle. Issues add their notes below it.
	const nameRow = (tone: Issue["tone"] | "ok") =>
		HStack(h, { gap: "2.5", align: "start", shrink: true, grow: true, className: "basis-56" }).children(
			DotSlot(h).children(StatusDot(h, { tone: dotTone(tone), size: "lg" })),
			VStack(h, { gap: "0.5", shrink: true }).children(
				HStack(h, { gap: "2.5", shrink: true }).children(
					Heading(h, {
						level: 3,
						variant: "section",
						className: typographyClass({ mono: true, truncate: true }),
					})
						.attr("title", label)
						.children(connector.scope_id),
					Badge(h, { variant: "meta", size: "xs" }).children(GCP_SCOPE_NAMES[connector.scope_type]),
				),
				Typography(h, { size: "xs", tone: "muted", truncate: true, as: "p" }).children(subtitle),
			),
		)
	const features = FeatureList(h, {
		idPrefix: `gcp-feature-${connector.id}`,
		bordered: false,
		className: "border-t border-border-subtle",
		rows: connectionFeatureRows(connector, log, metrics, inputs),
		// Intended: a viewer who may not manage sees why every switch is locked (Foldkit had no grants).
		lockReason: inputs.canManage ? undefined : Policy.denialFor("integrations:manage").message,
	})
	if (issues.length === 0)
		return Panel(h, { className: "@container" }).children(
			HStack(h, { align: "center", wrap: true, className: "gap-x-6 gap-y-2 py-3 pr-2 pl-4" }).children(
				nameRow("ok"),
				HStack(h, {
					gap: "6",
					align: "stretch",
					className: "order-last basis-full pl-6 @2xl:order-none @2xl:basis-auto @2xl:pl-0",
				}).children(
					Fact(h, "Last log", lastLog === null ? "Off" : ago(lastLog)),
					Fact(h, "Last metrics", lastRead === null ? "Off" : ago(lastRead)),
				),
				menu,
			),
			features,
		)
	return Panel(h, { className: "@container" }).children(
		VStack(h, { gap: "3", className: "pt-3 pr-2 pb-4 pl-4" }).children(
			HStack(h, { gap: "3", justify: "between" }).children(
				nameRow(issues[0]?.tone ?? "info"),
				h.div.class("shrink-0").children(menu),
			),
			VStack(h, { gap: "3", className: "pr-2" }).children(
				...Arr.map(issues, (issue) => IssueNote(h, issue, issues.length > 1)),
			),
		),
		h.div
			.class(
				"flex flex-col divide-y divide-border-subtle border-t border-border-subtle @md:flex-row @md:divide-x @md:divide-y-0",
			)
			.children(
				SignalView(
					h,
					"Logs",
					signalText(h, nowMs, timeZone, "logs", log, metrics),
					lastLog === null ? null : { href: gcpLogsHref(connector), label: "View logs" },
				),
				SignalView(
					h,
					"Metrics",
					signalText(h, nowMs, timeZone, "metrics", log, metrics),
					lastRead === null
						? null
						: { href: gcpInfraHref(connector), label: "View infrastructure" },
				),
			),
		features,
	)
}
