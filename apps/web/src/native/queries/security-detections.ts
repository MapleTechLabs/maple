// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The org's audit log detections, as a query keyed by org. */
import { AuditDetectionListResponse } from "@maple/domain/http"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { listDetections } from "../../page/security/kit/detection-api"
import { cachedRead } from "./define"

/** Every query of detections; a toggle, a delete or a save invalidates it. */
export const DetectionsTag = Query.Tag("securityDetections")

/** The list as a `ReadCache` read, under the key the Foldkit page built. */
export const detectionsRead = cachedRead({
	operation: "auditTrail.listDetections",
	idleTtlMs: 30_000,
	schema: AuditDetectionListResponse,
	orgId: ({ orgId }: { readonly orgId: string }) => orgId,
	input: () => ({}),
	load: () => Effect.mapError(listDetections, toLoadFailure),
})

/** Every detection of the org, newest first (the API caps an org at 50). */
export class ListDetections extends Query.Service<ListDetections>()("maple/ListSecurityDetections", {
	args: { orgId: Schema.String },
	success: AuditDetectionListResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [DetectionsTag],
}) {
	static readonly layer = this.toLayer(detectionsRead.fetcher)
}
