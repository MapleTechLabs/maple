import { V2SmartAlertsShadowDecision } from "@maple/domain/http/v2"
import type { SmartAlertsShadowDecisionKind } from "@maple/domain/smart-alerts-shadow"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { MapleApiV2Client } from "../../../../platform/api-clients"
import { AppRoute, hrefOf } from "../../../../route"

// The Smart Alerts reads, as Effects the page's Queries wrap, and the page's link.

/** How many decisions one page of the list asks for. */
export const SMART_ALERTS_PAGE_SIZE = 50

/** One page of decisions, newest minute first. */
export const SmartAlertsDecisionPage = Schema.Struct({
	data: Schema.Array(V2SmartAlertsShadowDecision),
	hasMore: Schema.Boolean,
	nextCursor: Schema.NullOr(Schema.String),
})
export type SmartAlertsDecisionPage = typeof SmartAlertsDecisionPage.Type

/** Where Smart Alerts sends pages and warnings for the org. */
export const readSmartAlertsSettings = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	return yield* client.smartAlerts.getSettings()
}).pipe(Effect.mapError(toLoadFailure))

/** Where the worker stands for the org, with its stored decision counts. */
export const readShadowStatus = Effect.gen(function* () {
	const client = yield* MapleApiV2Client
	return yield* client.smartAlerts.getShadow()
}).pipe(Effect.mapError(toLoadFailure))

/** A page of decisions: every kind or one, the first page or the one after `cursor`. */
export const listShadowDecisions = (
	decision: SmartAlertsShadowDecisionKind | null,
	cursor: string | null,
	filters?: Readonly<{
		service?: string | undefined
		since?: string | undefined
		until?: string | undefined
		limit?: number | undefined
	}>,
) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const page = yield* client.smartAlerts.listShadowDecisions({
			query: {
				limit: filters?.limit ?? SMART_ALERTS_PAGE_SIZE,
				decision: decision ?? undefined,
				cursor: cursor ?? undefined,
				service: filters?.service,
				since: filters?.since,
				until: filters?.until,
			},
		})
		return { data: page.data, hasMore: page.has_more, nextCursor: page.next_cursor }
	}).pipe(Effect.mapError(toLoadFailure))

export const smartAlertsHref = (decision: SmartAlertsShadowDecisionKind | null = null): string =>
	hrefOf(AppRoute.SmartAlerts({ search: decision === null ? {} : { decision } }))
