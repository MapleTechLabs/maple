// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Compliance readiness: the summary across frameworks and one framework's controls, keyed by org. */
import { ComplianceFrameworkId } from "@maple/domain/compliance"
import { ComplianceControlsResponse, ComplianceSummaryResponse } from "@maple/domain/http"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleInternalApiClient } from "../../platform/api-clients"

/** Every compliance read; Try again invalidates it. */
export const ComplianceTag = Query.Tag("securityCompliance")

/** The summary as the query reads it. */
const complianceSummaryRead = () =>
	Effect.flatMap(MapleInternalApiClient, (api) => api.compliance.summary()).pipe(
		Effect.mapError(toLoadFailure),
	)

/** One framework's controls as the query reads it. */
export const complianceControlsRead = ({
	framework,
}: {
	readonly orgId: string
	readonly framework: ComplianceFrameworkId
}) =>
	Effect.flatMap(MapleInternalApiClient, (api) => api.compliance.controls({ query: { framework } })).pipe(
		Effect.mapError(toLoadFailure),
	)

export class ReadComplianceSummary extends Query.Service<ReadComplianceSummary>()(
	"maple/ReadComplianceSummary",
	{
		args: { orgId: Schema.String },
		success: ComplianceSummaryResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ComplianceTag],
	},
) {
	static readonly layer = this.toLayer(complianceSummaryRead)
}

export class ReadComplianceControls extends Query.Service<ReadComplianceControls>()(
	"maple/ReadComplianceControls",
	{
		args: { orgId: Schema.String, framework: ComplianceFrameworkId },
		success: ComplianceControlsResponse,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ComplianceTag],
	},
) {
	static readonly layer = this.toLayer(complianceControlsRead)
}
