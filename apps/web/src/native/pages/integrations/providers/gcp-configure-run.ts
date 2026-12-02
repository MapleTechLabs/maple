// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The Set up step with the script, as `view-gcp-configure-run`: what the run applies, the script
 * and who may run it, Maple's view of the run as it reports, and the finished setup.
 */
import { EDIT_LINK } from "../../../../page/infra-integrations/gcp/integration/gcp-classes"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { Button } from "@maple/views/kit/Button"
import { Heading } from "@maple/views/kit/Heading"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr } from "effect"
import {
	GCP_SCOPE_NAMES,
	gcpLogFilterChoice,
	gcpScopeRoles,
	gcpScriptOverdue,
} from "../../../../page/infra-integrations/gcp/connector-state"
import { DOCS } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-copy"
import { runConfirmed } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-derive"
import type { ApplyOpened } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import { filterShort } from "../../../../page/infra-integrations/gcp/integration/view-gcp-configure-filter"
import { RelativeTime } from "../../../kit/RelativeTime"
import { ConfigureFooter, ConfigureHeader, ConfigurePanel } from "./gcp-configure-choose"
import { FileCard } from "./gcp-configure-file"
import { Applied, RunStatus } from "./gcp-configure-status"
import {
	Chip,
	ExternalLink,
	FooterNote,
	Mono,
	OpenCloudShellButton,
	type ScriptFailure,
	SMALL,
} from "./gcp-parts"
import { type GcpConfigure, GcpCardMessage as Msg } from "./gcp-model"

type H = Html.H<Msg>
type Children = ReadonlyArray<View.Content<Msg> | string>

/** What the run applies, so it is never a black box, and the way back to change it. */
export const RunSummary = (h: H, connector: V2GcpConnector, logFilter: string, byScript = true) => {
	const removed = byScript ? "removed by this run" : "to remove"
	const capabilities = Arr.filter(
		[
			connector.logs_enabled
				? `Logs · ${logFilter}`
				: connector.applied_logs_enabled === true
					? `Logs · ${removed}`
					: null,
			connector.metrics_enabled
				? "Metrics"
				: connector.applied_metrics_enabled === true
					? `Metrics · ${removed}`
					: null,
			connector.security_enabled ? "Security findings" : null,
		],
		(label) => label !== null,
	)
	return HStack(h, { gap: "2", wrap: true }).children(
		Chip(h, [
			Typography(h, { tone: "muted" }).children(GCP_SCOPE_NAMES[connector.scope_type]),
			Typography(h, { mono: true }).children(connector.scope_id),
		]),
		connector.scope_type !== "project" &&
			Chip(h, [
				Typography(h, { tone: "muted" }).children("Host"),
				Typography(h, { mono: true }).children(connector.project_id),
			]),
		...Arr.map(capabilities, (label) => Chip(h, [label])),
		Button(h, { variant: "link", size: "xs", className: EDIT_LINK }, ["Edit"]).on(
			"click",
			Msg.ClickedRunEdit(),
		),
	)
}

/** Who may run or apply a setup: an Owner of the host project with the scope's roles. */
export const RunAs = (h: H, connector: V2GcpConnector): Children => {
	const scopeRoles = gcpScopeRoles(connector.scope_type, connector)
	const role = (name: string) => Typography(h, { tone: "foreground" }).children(name)
	return [
		"as an ",
		role("Owner"),
		" of ",
		...(connector.scope_type === "project" ? [] : ["the host project "]),
		Mono(h, connector.project_id),
		...Arr.flatMap(scopeRoles, (name, index) => [index === 0 ? " who also has " : " and ", role(name)]),
		...(scopeRoles.length > 0 ? [` on the ${connector.scope_type}`] : []),
		".",
	]
}

/** The setup script with Copy and Open in Cloud Shell, and who may run it. */
export const ScriptSection = (
	h: H,
	configure: GcpConfigure,
	connector: V2GcpConnector,
	state: Readonly<{ script: string | null; failure: ScriptFailure | null }>,
) =>
	VStack(h, { gap: "3", as: "section" }).children(
		VStack(h, { gap: "0.5" }).children(
			Heading(h, { level: 3, variant: "subsection" }).children("Run this script in Cloud Shell"),
			h.p.class(SMALL).children("Nothing changes in Google Cloud until it runs."),
		),
		FileCard(h, configure, {
			name: "setup.sh",
			text: state.script,
			failure: state.failure,
			secret: true,
			children: [OpenCloudShellButton(h, connector.project_id, "default")],
		}),
		h.p
			.class(SMALL)
			.children(
				"Run it ",
				...RunAs(h, connector),
				" ",
				!connector.logs_enabled && connector.applied_logs_enabled === true
					? "Takes one to two minutes. "
					: "Takes about a minute and is safe to run again. ",
				ExternalLink(h, `${DOCS}#roles-for-running-the-script`, "Roles if you aren't an Owner"),
			),
	)

export const ApplyStage = (
	h: H,
	configure: GcpConfigure,
	connector: V2GcpConnector,
	options: Readonly<{
		title: Children
		opened: ApplyOpened
		nowMs: number
		timeZone: string
		script: string | null
		failure: ScriptFailure | null
	}>,
) => {
	const { opened, nowMs } = options
	const reportedAt = connector.setup_reported_at
	if (runConfirmed(connector, opened, nowMs))
		return [
			ConfigureHeader(h, options.title, null),
			ConfigurePanel(h).children(Applied(h, connector, nowMs)),
			ConfigureFooter(h).children(
				reportedAt !== null &&
					FooterNote(h, [
						RelativeTime(h, {
							value: reportedAt,
							nowMs,
							timeZone: options.timeZone,
							prefix: "Setup finished",
						}),
					]),
				Button(h, {}, ["Done"]).on("click", Msg.ClosedConfigure()),
			),
		]
	const overdue = !opened.rerun && gcpScriptOverdue(connector, opened.at, nowMs)
	const choice = gcpLogFilterChoice(configure.filter, connector.applied_logs_enabled === true)
	return [
		ConfigureHeader(h, options.title, 3),
		ConfigurePanel(h, vstackClass({ gap: "5" })).children(
			RunSummary(h, connector, filterShort(choice)),
			ScriptSection(h, configure, connector, options),
		),
		RunStatus(h, connector, { opened, overdue, nowMs, method: "script" }),
		ConfigureFooter(h).children(
			FooterNote(h, ["Saved. Close this any time and come back to it."]),
			Button(h, { variant: "outline" }, ["Close"]).on("click", Msg.ClosedConfigure()),
		),
	]
}
