// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Smart Alerts shadow reads: where the worker stands for the org, and its decisions a page at a time. */
import { V2SmartAlertsShadow } from "@maple/domain/http/v2"
import { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Command, Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	listShadowDecisions,
	readShadowStatus,
	SmartAlertsDecisionPage,
} from "../pages/alerts/model/smart/data"

/** Every read of Smart Alerts shadow mode; Try again invalidates it. */
export const SmartAlertsTag = Query.Tag("smartAlerts")

/** The shadow status and the stored decision counts. The worker reports every minute. */
export class GetSmartAlertsShadow extends Query.Service<GetSmartAlertsShadow>()(
	"maple/GetSmartAlertsShadow",
	{
		args: { orgId: Schema.String },
		success: V2SmartAlertsShadow,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SmartAlertsTag],
	},
) {
	static readonly layer = this.toLayer(() => readShadowStatus)
}

/** A page of decisions: the first without a cursor, each "Load more" by the cursor before it. */
export class ListSmartAlertsDecisionsPage extends Query.Service<ListSmartAlertsDecisionsPage>()(
	"maple/ListSmartAlertsDecisionsPage",
	{
		args: {
			orgId: Schema.String,
			decision: Schema.NullOr(SmartAlertsShadowDecisionKind),
			cursor: Schema.NullOr(Schema.String),
		},
		success: SmartAlertsDecisionPage,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SmartAlertsTag],
	},
) {
	static readonly layer = this.toLayer(({ decision, cursor }) => listShadowDecisions(decision, cursor))
}

/** Reads the status and the decisions again (Try again). */
export class RefreshSmartAlerts extends Command.Service<RefreshSmartAlerts>()("smartAlerts/Refresh", {
	invalidates: () => [SmartAlertsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
