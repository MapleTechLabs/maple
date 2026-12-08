import type { V2GcpConnector } from "@maple/domain/http/v2"
import { gcpNothingSeen } from "../connector-state"
import { encodeLogAttributeFilter } from "@maple/views/lib/log-attribute-filters"
import { AppRoute, hrefOf } from "../../../../../route/index"

/** No setup reported and no data arrived: as far as Maple knows, nothing exists in Google Cloud. */
export const neverReported = (connector: V2GcpConnector): boolean => gcpNothingSeen(connector)

/** The logs this connection forwarded: ingest stamps each with the connection's id. */
export const gcpLogsHref = (connector: V2GcpConnector): string =>
	hrefOf(
		AppRoute.Logs({
			search: {
				attrs: [
					encodeLogAttributeFilter({
						source: "resource",
						key: "maple_gcp_connector_id",
						value: connector.id,
						negated: false,
					}),
				],
			},
		}),
	)

/** The infrastructure page, narrowed to the project when the connection is one. */
export const gcpInfraHref = (connector: V2GcpConnector): string =>
	hrefOf(
		AppRoute.InfraGcp({
			search: connector.scope_type === "project" ? { project: connector.scope_id } : {},
		}),
	)
