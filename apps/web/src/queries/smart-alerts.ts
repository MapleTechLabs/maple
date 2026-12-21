/** Smart Alerts: where the worker stands for the org, its decisions a page at a time, and where it sends them. */
import {
	V2SmartAlertsSettings,
	V2SmartAlertsSettingsParams,
	V2SmartAlertsShadow,
	V2SmartAlertsShadowDecision,
} from "@maple/domain/http/v2"
import { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { Command, Query } from "effect/ui"
import { Array as Arr, Effect, Number as Num, Schema } from "effect"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { MapleApiV2Client } from "../platform/api-clients"
import {
	listShadowDecisions,
	readShadowStatus,
	readSmartAlertsSettings,
	SmartAlertsDecisionPage,
} from "../pages/alerts/model/smart/data"
import { uniqueDecisions } from "../pages/alerts/model/smart/decisions"
import { SmartAlertsMessage } from "../pages/alerts/smart/messages"

/** Every read of Smart Alerts; Try again and the minute tick invalidate it. */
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

const MAX_INCIDENT_DECISION_PAGES = 5

/** Decisions for one service inside an incident's time window, newest first (following cursors so trigger evidence is kept). */
export class ListIncidentSmartAlertDecisions extends Query.Service<ListIncidentSmartAlertDecisions>()(
	"maple/ListIncidentSmartAlertDecisions",
	{
		args: {
			orgId: Schema.String,
			service: Schema.String,
			since: Schema.String,
			until: Schema.NullOr(Schema.String),
			version: Schema.String,
		},
		success: Schema.Array(V2SmartAlertsShadowDecision),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SmartAlertsTag],
	},
) {
	static readonly layer = this.toLayer(({ service, since, until }) =>
		Effect.gen(function* () {
			const filters = {
				service,
				since,
				until: until ?? undefined,
				limit: 50,
			}
			const readPage = (
				cursor: string | null,
				remaining: number,
				acc: ReadonlyArray<V2SmartAlertsShadowDecision>,
			): Effect.Effect<
				ReadonlyArray<V2SmartAlertsShadowDecision>,
				LoadFailure,
				MapleApiV2Client
			> =>
				Effect.flatMap(listShadowDecisions(null, cursor, filters), (page) => {
					const combined = uniqueDecisions([...acc, ...page.data])
					const hasTrigger = Arr.some(
						combined,
						(d) => d.decision === "page" || d.decision === "warn",
					)
					if (!page.hasMore || page.nextCursor === null || remaining <= 1 || hasTrigger) {
						return Effect.succeed(combined)
					}
					return readPage(page.nextCursor, Num.subtract(remaining, 1), combined)
				})
			return yield* readPage(null, MAX_INCIDENT_DECISION_PAGES, [])
		}),
	)
}

/** The destinations Smart Alerts notifies for pages and for warnings. */
export class ReadSmartAlertsSettings extends Query.Service<ReadSmartAlertsSettings>()(
	"maple/ReadSmartAlertsSettings",
	{
		args: { orgId: Schema.String },
		success: V2SmartAlertsSettings,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [SmartAlertsTag],
	},
) {
	static readonly layer = this.toLayer(() => readSmartAlertsSettings)
}

/** Reads the status, the decisions and the settings again (Try again, the minute tick). */
export class RefreshSmartAlerts extends Command.Service<RefreshSmartAlerts>()("smartAlerts/Refresh", {
	invalidates: () => [SmartAlertsTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Saves both destination lists at once; what the API stored becomes the settings read. */
export class SaveSmartAlertsSettings extends Command.Service<SaveSmartAlertsSettings>()(
	"smartAlerts/SaveSettings",
	{
		args: { orgId: Schema.String, params: V2SmartAlertsSettingsParams },
		success: SmartAlertsMessage,
		writes: (success, { orgId }) =>
			success._tag === "SavedSettings"
				? [ReadSmartAlertsSettings.set({ orgId }, success.settings)]
				: [],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ params }) =>
					client.smartAlerts.updateSettings({ payload: params }).pipe(
						Effect.match({
							onSuccess: (settings) => SmartAlertsMessage.SavedSettings({ settings }),
							onFailure: (error) =>
								SmartAlertsMessage.FailedSaveSettings({
									error: toLoadFailure(error).message,
								}),
						}),
					),
		),
	)
}
