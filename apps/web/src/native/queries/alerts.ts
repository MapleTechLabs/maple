// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The org's alert rules, live from their Electric collection, for native alert pages. */
import { AlertRuleRowSchema } from "@maple/web-data/collections/alerts"
import { Query } from "@effect/ui"
import { Schema } from "effect"
import { liveRows, orgLiveQuery } from "./live"

/** `alert_rules`, newest edit first (the server's `listRules` order), as the hub's `ruleRows` reads them. */
export class LiveAlertRules extends Query.StreamService<LiveAlertRules>()("maple/LiveAlertRules", {
	args: { orgId: Schema.String },
	success: Schema.Array(AlertRuleRowSchema),
}) {
	static readonly layer = this.toLayer(
		orgLiveQuery((set) =>
			liveRows((q) => q.from({ r: set.alertRules }).orderBy(({ r }) => r.updated_at, "desc")),
		),
	)
}
