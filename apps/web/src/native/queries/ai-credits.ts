// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** This cycle's AI credit usage, as a query keyed by org. */
import { AiCreditUsageResponse } from "@maple/domain/http"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleInternalApiClient } from "../../platform/api-clients"

/** Every read of AI credit usage; Try again invalidates it. */
export const AiCreditUsageTag = Query.Tag("aiCreditUsage")

/** This cycle's AI credits by surface, model and code review (the API resolves the cycle). */
export class ReadAiCreditUsage extends Query.Service<ReadAiCreditUsage>()("maple/ReadAiCreditUsage", {
	args: { orgId: Schema.String },
	success: AiCreditUsageResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AiCreditUsageTag],
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const client = yield* MapleInternalApiClient
			return () => Effect.mapError(client.billing.getAiCreditUsage(), toLoadFailure)
		}),
	)
}
