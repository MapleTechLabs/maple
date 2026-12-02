// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Compliance readiness: the summary across frameworks and one framework's controls, keyed by org. */
import { ComplianceFrameworkId } from "@maple/domain/compliance"
import { ComplianceControlsResponse, ComplianceSummaryResponse } from "@maple/domain/http"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleInternalApiClient } from "../../platform/api-clients"
import { cachedRead } from "./define"

/** Every compliance read; Try again invalidates it. */
export const ComplianceTag = Query.Tag("securityCompliance")

/** The summary as a `ReadCache` read, under the key the Foldkit page built. */
export const complianceSummaryRead = cachedRead({
	operation: "compliance.summary",
	idleTtlMs: 30_000,
	schema: ComplianceSummaryResponse,
	orgId: ({ orgId }: { readonly orgId: string }) => orgId,
	input: () => ({}),
	load: () =>
		Effect.flatMap(MapleInternalApiClient, (api) => api.compliance.summary()).pipe(
			Effect.mapError(toLoadFailure),
		),
})

/** One framework's controls as a `ReadCache` read. */
export const complianceControlsRead = cachedRead({
	operation: "compliance.controls",
	idleTtlMs: 30_000,
	schema: ComplianceControlsResponse,
	orgId: ({ orgId }: { readonly orgId: string; readonly framework: ComplianceFrameworkId }) => orgId,
	input: ({ framework }) => ({ framework }),
	load: ({ framework }) =>
		Effect.flatMap(MapleInternalApiClient, (api) => api.compliance.controls({ query: { framework } })).pipe(
			Effect.mapError(toLoadFailure),
		),
})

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
	static readonly layer = this.toLayer(complianceSummaryRead.fetcher)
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
	static readonly layer = this.toLayer(complianceControlsRead.fetcher)
}
