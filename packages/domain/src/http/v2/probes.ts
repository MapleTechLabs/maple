import { HttpApiEndpoint, HttpApiGroup, OpenApi } from "effect/http-api"
import { Schema } from "effect"
import { ProbeReport, ProbeClientConfiguration, ProbePersistenceError, ProbeScope } from "../probes"
import { AuthorizationV2 } from "./auth"
import { publicError } from "./public-error"
import { EndpointAccess, requires } from "../endpoint-access"

export class V2ProbesApiGroup extends HttpApiGroup.make("probes")
	.add(
		HttpApiEndpoint.get("config", "/config", {
			query: ProbeScope,
			success: ProbeClientConfiguration,
			error: [publicError(ProbePersistenceError)],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "getProbeConfiguration",
				summary: "Read a service's probe configuration",
				description:
					"Poll with probes:read and the exact service and environment. A null target stops capture. Expiry is Unix time in milliseconds.",
			}),
		),
	)
	.prefix("/v2/probes")
	.middleware(AuthorizationV2)
	.annotate(EndpointAccess, requires("probes:read"))
	.annotateMerge(
		OpenApi.annotations({
			title: "Probes",
			description: "Temporary instrumentation for opted-in services.",
		}),
	) {}

// Separate family so the SDK credential cannot publish an activation.
export class V2ProbeReportsApiGroup extends HttpApiGroup.make("probeReports")
	.add(
		HttpApiEndpoint.post("report", "/", {
			payload: ProbeReport,
			success: Schema.Struct({ received_at_ms: Schema.Int }),
			error: [publicError(ProbePersistenceError)],
		}).annotateMerge(
			OpenApi.annotations({
				identifier: "reportProbeTargets",
				summary: "Report available probe targets",
				description:
					"Replaces this process's target names, approved parameters and binding state. Requires probe_reports~SERVICE~ENVIRONMENT:write for this deployment. Omit all captured values.",
			}),
		),
	)
	.prefix("/v2/probe_reports")
	.middleware(AuthorizationV2)
	.annotate(EndpointAccess, requires("probes:report"))
	.annotateMerge(
		OpenApi.annotations({
			title: "Probe reports",
			description: "SDK target discovery and binding status.",
		}),
	) {}
