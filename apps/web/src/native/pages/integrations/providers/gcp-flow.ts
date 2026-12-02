// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Google Cloud in `/sources/new`'s flow (Effect UI), as `gcp/integration/flow-gcp`: a scope by ID and
 * how to apply the setup, what to collect (the create), then the setup in Google Cloud. The steps are
 * `gcp-flow-steps` and `gcp-flow-view`.
 */
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { Array as Arr, Option, String as Str } from "effect"
import {
	GCP_SCOPE_NAMES,
	gcpConnectionState,
	gcpScopeLabel,
	gcpScriptOverdue,
	isGcpProjectId,
	isGcpResourceNumber,
} from "../../../../page/infra-integrations/gcp/connector-state"
import { runConfirmed } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-derive"
import type { FlowSpec, LiveHealth } from "../../sources/connect/flow"
import type { GcpConfigure, GcpDraft } from "./gcp-model"

/** The connection this visit created, as the status last listed it (the create's answer until then). */
export const flowConnectorOf = (
	draft: GcpDraft | null,
	connectors: ReadonlyArray<V2GcpConnector>,
): V2GcpConnector | null => {
	const created = draft?.created ?? null
	return created === null
		? null
		: Option.getOrElse(
				Arr.findFirst(connectors, (entry) => entry.id === created.id),
				() => created,
			)
}

/** What a connection collects, in a few words: "Logs + metrics", "Logs + metrics + security findings". */
export const collectsLabel = (
	flags: Pick<V2GcpConnector, "logs_enabled" | "metrics_enabled" | "security_enabled">,
): string => {
	const parts = Arr.filter(
		[
			flags.logs_enabled ? "logs" : null,
			flags.metrics_enabled ? "metrics" : null,
			flags.security_enabled ? "security findings" : null,
		],
		(part) => part !== null,
	)
	const label = parts.length === 1 ? `${parts[0] ?? ""} only` : Arr.join(parts, " + ")
	return Str.capitalize(label)
}

export type ScopeCheck = "empty" | "bad-id" | "bad-host" | "ready"

const isScopeReady = (draft: GcpDraft): boolean => {
	const scopeId = Str.trim(draft.scopeId.value)
	return draft.scopeType === "project"
		? isGcpProjectId(scopeId)
		: isGcpResourceNumber(scopeId) && isGcpProjectId(Str.trim(draft.hostProjectId.value))
}

/** What the typed IDs say before anything is sent: the only check there is without a sign-in. */
export const scopeCheck = (draft: GcpDraft): ScopeCheck => {
	const scopeId = Str.trim(draft.scopeId.value)
	if (isScopeReady(draft)) return "ready"
	if (scopeId === "") return "empty"
	const idValid = draft.scopeType === "project" ? isGcpProjectId(scopeId) : isGcpResourceNumber(scopeId)
	return idValid ? "bad-host" : "bad-id"
}

const liveOf = (configure: GcpConfigure, connector: V2GcpConnector, nowMs: number): LiveHealth => {
	const state = gcpConnectionState(connector, nowMs)
	if (state === "attention") return "attention"
	if (state === "healthy") return "healthy"
	const opened = configure.opened
	const overdue =
		opened !== null &&
		configure.method === "script" &&
		!runConfirmed(connector, opened, nowMs) &&
		gcpScriptOverdue(connector, opened.at, nowMs)
	return overdue ? "attention" : "pending"
}

export type GcpFlowInputs = Readonly<{
	draft: GcpDraft | null
	configure: GcpConfigure | null
	connectors: ReadonlyArray<V2GcpConnector>
	nowMs: number
}>

export const gcpFlowSpec = ({ draft, configure, connectors, nowMs }: GcpFlowInputs): FlowSpec => {
	const connector = flowConnectorOf(draft, connectors)
	const check = draft === null ? "empty" : scopeCheck(draft)
	const connected =
		connector !== null
			? gcpScopeLabel(connector)
			: draft !== null && check === "ready"
				? `${GCP_SCOPE_NAMES[draft.scopeType]} ${Str.trim(draft.scopeId.value)}`
				: null
	const live = configure === null || connector === null ? "pending" : liveOf(configure, connector, nowMs)
	return {
		stages: ["connect", "choose", "live"],
		connected,
		chosen: connector === null ? null : collectsLabel(connector),
		live,
		hint: {
			connect:
				connected !== null
					? "Looks right. Next, choose what to collect."
					: check === "bad-host"
						? "Enter a valid host project ID to continue."
						: check === "bad-id"
							? "Fix the ID to continue."
							: "Enter an ID to continue.",
			choose:
				draft?.isCreating === true
					? "Creating the connection."
					: connector === null
						? "Create the connection to continue."
						: "Saved. Next, apply the setup in Google Cloud.",
			live:
				live === "healthy"
					? "Live. Data keeps arriving on its own."
					: live === "attention"
						? "Saved. Fix what the checklist names; nothing is lost."
						: "Saved. Leave any time; progress shows on the source page.",
		},
	}
}
