// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The alert rule page's reads: its window, the newest page of its recorded checks with the window
 * summary, and the org's recent deliveries. The rule's live rows come from `./overview`, its
 * preview and silences from `./alerts-core`.
 */
import {
	AlertCheckDocument,
	AlertDeliveryEventDocument,
	AlertRuleId,
	IsoDateTimeString,
} from "@maple/domain/http"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { v2CheckToDocument } from "@maple/web-data/alerts/form-utils"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import { resolveWindow, TimeWindow } from "../data/time-range"
import { CheckSummary, fetchCheckSummary } from "../pages/alerts/model/shared/check-summary"
import { listDeliveries } from "../pages/alerts/model/shared/commands"
import { MapleApiV2Client } from "../platform/api-clients"

/** Every read Reload refreshes on the rule page (its checks, preview and deliveries). */
export const AlertRuleReadsTag = Query.Tag("alert-rule-reads")

/** How many checks one page holds. */
export const CHECKS_PAGE_LIMIT = 100

/** The window resolved against the clock, and the clock it was read at. */
export const RuleWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type RuleWindow = typeof RuleWindow.Type

/**
 * The window the URL's range names, 24h by default. A clock read: the first snaps to the minute,
 * a Reload (a new `refreshVersion`) reads up to now.
 */
export class ResolveRuleWindow extends Query.Service<ResolveRuleWindow>()("maple/ResolveRuleWindow", {
	args: {
		startTime: Schema.optional(Schema.String),
		endTime: Schema.optional(Schema.String),
		preset: Schema.String,
		timeZone: Schema.String,
		refreshVersion: Schema.Number,
	},
	success: RuleWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow(
				{ startTime, endTime, preset, snap: refreshVersion === 0, timeZone },
				nowMs,
			),
			nowMs,
		})),
	)
}

/** The newest checks page plus the window summary. */
export const ChecksResponse = Schema.Struct({
	checks: Schema.Array(AlertCheckDocument),
	hasMore: Schema.Boolean,
	nextCursor: Schema.NullOr(Schema.String),
	summary: CheckSummary,
})
export type ChecksResponse = typeof ChecksResponse.Type

const RangeArgs = {
	ruleId: AlertRuleId,
	since: IsoDateTimeString,
	until: IsoDateTimeString,
}

/** The newest page of the rule's checks in the window, with the window's summary, together. */
export class ListRuleChecks extends Query.Service<ListRuleChecks>()("maple/ListRuleChecks", {
	args: { orgId: Schema.String, ...RangeArgs },
	success: ChecksResponse,
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [AlertRuleReadsTag],
}) {
	static readonly layer = this.toLayer(({ ruleId, since, until }) =>
		Effect.gen(function* () {
			const client = yield* MapleApiV2Client
			const [response, summary] = yield* Effect.all(
				[
					client.alertRules.checks({
						params: { id: ruleId },
						query: { since, until, limit: CHECKS_PAGE_LIMIT },
					}),
					fetchCheckSummary(ruleId, since, until),
				],
				{ concurrency: "unbounded" },
			)
			return {
				checks: Arr.map(response.data, v2CheckToDocument),
				hasMore: response.has_more,
				nextCursor: response.next_cursor,
				summary,
			}
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}

/** The org's latest deliveries (one page); the page keeps this rule's. */
export class ListRecentDeliveries extends Query.Service<ListRecentDeliveries>()(
	"maple/ListRecentDeliveries",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(AlertDeliveryEventDocument),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [AlertRuleReadsTag],
	},
) {
	static readonly layer = this.toLayer(() => listDeliveries())
}

/** One bounded page of checks in `[since, until]`, optionally of one status, after `cursor`. */
export const readChecksPage = (
	args: Readonly<{
		ruleId: AlertRuleId
		since: IsoDateTimeString
		until: IsoDateTimeString
		cursor?: string | undefined
		status?: "breached" | "healthy" | "skipped" | "error" | undefined
	}>,
) =>
	Effect.gen(function* () {
		const client = yield* MapleApiV2Client
		const base = { since: args.since, until: args.until, limit: CHECKS_PAGE_LIMIT }
		const withCursor = args.cursor === undefined ? base : { ...base, cursor: args.cursor }
		const page = yield* client.alertRules.checks({
			params: { id: args.ruleId },
			query: args.status === undefined ? withCursor : { ...withCursor, status: args.status },
		})
		return { checks: Arr.map(page.data, v2CheckToDocument), nextCursor: page.next_cursor }
	}).pipe(Effect.mapError(toLoadFailure))
