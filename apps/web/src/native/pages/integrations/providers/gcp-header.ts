// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * Google Cloud's status line in the integration header, as `view-gcp`'s `gcpHeaderStatus`: the worst
 * connection's state, how many connections share it, and how many projects send data.
 */
import type { Html } from "@effect/ui/html"
import type { V2GcpIntegration } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import {
	GCP_CONNECTION_LABEL,
	gcpConnectionState,
	gcpWorstState,
} from "../../../../page/infra-integrations/gcp/connector-state"
import { HEALTH_TONE } from "../../../../page/integrations/derive"

export const GcpHeaderStatus = <M>(h: Html.H<M>, status: V2GcpIntegration, nowMs: number) => {
	const connectors = status.connectors
	const states = Arr.map(connectors, (connector) => gcpConnectionState(connector, nowMs))
	const worst = gcpWorstState(states)
	const inWorst = Arr.filter(states, (state) => state === worst).length
	const projects = Arr.reduce(
		connectors,
		0,
		(sum, connector) =>
			sum + (connector.scope_type === "project" ? 1 : connector.discovered_project_count),
	)
	return HStack(h, {
		gap: "1.5",
		align: "center",
		className: "font-display text-ui/5 text-muted-foreground",
	}).children(
		StatusDot(h, {
			tone: HEALTH_TONE[worst === "attention" || worst === "healthy" ? worst : "pending"],
		}),
		GCP_CONNECTION_LABEL[worst],
		...(inWorst < connectors.length ? [` · ${inWorst} of ${connectors.length} connections`] : []),
		...(projects > 1 ? [` · ${countLabel(projects, "project")}`] : []),
	)
}

/** Google Cloud's header slots: its own status line once the status has loaded. */
export const gcpHeaderSlots = <M>(
	h: Html.H<M>,
	inputs: Readonly<{ status: V2GcpIntegration | null; nowMs: number }>,
) => (inputs.status === null ? {} : { statusLine: GcpHeaderStatus(h, inputs.status, inputs.nowMs) })
