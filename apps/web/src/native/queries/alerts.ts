// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alerts area's reads: live destinations, SLOs and the services an alert can watch. */
import { SloId } from "@maple/domain"
import { V2Slo } from "@maple/domain/http/v2"
import { AlertDestinationRowSchema } from "@maple/web-data/collections/alerts"
import { Query } from "@effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { readRecentServiceNames } from "../../page/alerts/shared/services"
import { retrieveSlo } from "../../page/alerts/shared/slo-commands"
import { liveRows, orgLiveQuery } from "./live"

/** Every query of SLOs; an SLO write invalidates it. */
export const SlosTag = Query.Tag("slos")

/** `alert_destinations_v2`, newest edit first. */
export class AlertDestinationRows extends Query.StreamService<AlertDestinationRows>()(
	"maple/AlertDestinationRows",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(AlertDestinationRowSchema),
	},
) {
	static readonly layer = this.toLayer(
		orgLiveQuery((set) =>
			liveRows((q) => q.from({ d: set.alertDestinations }).orderBy(({ d }) => d.updated_at, "desc")),
		),
	)
}

/** One SLO. */
export class RetrieveSlo extends Query.Service<RetrieveSlo>()("maple/RetrieveSlo", {
	args: { orgId: Schema.String, sloId: SloId },
	success: V2Slo,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [SlosTag],
}) {
	static readonly layer = this.toLayer(({ sloId }) => retrieveSlo(sloId))
}

/** The services traced in the last day; empty when the read fails, so a picker still opens. */
export class RecentServiceNames extends Query.Service<RecentServiceNames>()("maple/RecentServiceNames", {
	args: { orgId: Schema.String },
	success: Schema.Array(Schema.String),
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(() =>
		readRecentServiceNames.pipe(Effect.orElseSucceed((): ReadonlyArray<string> => [])),
	)
}
