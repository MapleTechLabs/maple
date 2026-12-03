// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The viewer's permissions in an org, as a query keyed by org. */
import * as Policy from "@maple/domain/policy"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { readSessionGrants, SessionTenant } from "../../data/session-tenant"

/** The session's grants, `null` when they could not be read (unknown is not a denial). */
export class ReadSessionGrants extends Query.Service<ReadSessionGrants>()("maple/ReadSessionGrants", {
	args: { orgId: Schema.String },
	success: Schema.NullOr(Schema.Array(Policy.PermissionName)),
	staleTime: "5 minutes",
	persist: true,
}) {
	static readonly layer = this.toLayer(
		Effect.gen(function* () {
			const tenant = yield* SessionTenant
			return () => readSessionGrants.pipe(Effect.provideService(SessionTenant, tenant))
		}),
	)
}
