import type { V2GcpIntegration } from "@maple/domain/http/v2"
import { countLabel } from "@maple/ui/lib/format"
import { Array as Arr } from "effect"
import { GCP_CONNECTION_LABEL, gcpConnectionState, gcpScopeLabel, gcpWorstState } from "../connector-state"
import {
	type CardStatus,
	fold,
	type IntegrationOverview,
	isoMs,
	lastSyncOf,
	maxMs,
	NOT_CONNECTED,
	SET_UP,
	unavailableOverview,
	unavailableStatus,
} from "../../../../integrations/model/overview"
import { type ProviderSummary } from "../../../../integrations/model/provider"
import { GCP_STATUS_READ } from "./gcp"

// Google Cloud's part of `/integrations` and `/sources/new`: its connections, usage band, removal
// and cleanup scripts, and the configure wizard that creates and changes a connection.

type Status = V2GcpIntegration

export const GCP_SUMMARY: ProviderSummary<Status> = {
	id: "gcp",
	statusRead: GCP_STATUS_READ,
	cardStatus: (slot) =>
		fold(
			slot,
			(status): CardStatus =>
				status.connectors.length === 0
					? NOT_CONNECTED
					: { label: countLabel(status.connectors.length, "connection"), variant: "ok" },
			unavailableStatus,
		),
	overview: (slot, { nowMs }) =>
		fold(
			slot,
			(status): IntegrationOverview => {
				const connectors = status.connectors
				if (connectors.length === 0) return SET_UP
				const states = Arr.map(connectors, (connector) => gcpConnectionState(connector, nowMs))
				const count = (state: (typeof states)[number]) =>
					Arr.filter(states, (entry) => entry === state).length
				const worst = gcpWorstState(states)
				const lastData = maxMs(
					Arr.map(
						Arr.flatMap(connectors, (connector) => [
							connector.logs_enabled ? connector.last_log_received_at : null,
							connector.metrics_enabled ? connector.last_metrics_received_at : null,
						]),
						isoMs,
					),
				)
				return {
					kind: "connected",
					health: worst === "attention" || worst === "healthy" ? worst : "pending",
					stateLabel: GCP_CONNECTION_LABEL[worst],
					context:
						connectors.length === 1 && connectors[0] !== undefined
							? gcpScopeLabel(connectors[0])
							: countLabel(connectors.length, "connection"),
					stat: Arr.join(
						Arr.filter(
							[
								Arr.some(connectors, (connector) => connector.logs_enabled) ? "Logs" : null,
								Arr.some(connectors, (connector) => connector.metrics_enabled)
									? "Metrics and resources"
									: null,
								Arr.some(connectors, (connector) => connector.security_enabled)
									? "Security findings"
									: null,
							],
							(part) => part !== null,
						),
						" · ",
					),
					lastSync: worst === "waiting" ? null : lastSyncOf(lastData, "last data"),
					issue:
						worst === "attention"
							? `${countLabel(count("attention"), "connection")} failing`
							: worst === "setup-pending" || worst === "changes-pending"
								? "Finish setup"
								: null,
				}
			},
			unavailableOverview,
		),
}
