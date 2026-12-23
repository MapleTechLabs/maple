/**
 * The analyst Overview's reads: the clock, the uptime checks and SLOs the alerts tabs read, and the
 * window's top open errors. Reload invalidates `AnalystHomeTag`; the live alert rows and presence
 * are the engineers' Overview's (`./overview`).
 */
import { V2UptimeMonitor } from "@maple/domain/http/v2"
import { Query } from "effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { getErrorsByType } from "@maple/web-data/warehouse/errors"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import { errorIssueFromV2 } from "../data/error-issues"
import { listSloRows } from "../pages/alerts/model/shared/slo-commands"
import { listMonitors } from "../kit/uptime/commands"
import { MapleApiV2Client } from "../platform/api-clients"
import { busiestMatches, RANK_LOOKUP_LIMIT, VOLUME_RANK_LIMIT } from "../pages/errors/hub-data"
import { SECTION_ROWS, SloRow, TopError, topErrorsOf } from "../pages/overview/analyst-data"

/** Every analyst read Reload and Try again ask again. */
export const AnalystHomeTag = Query.Tag("analyst-home")

/** One tag per read, so a section's Try again asks only its own read again. */
export const AnalystReadTags = {
	Monitors: Query.Tag("analyst-home-monitors"),
	Slos: Query.Tag("analyst-home-slos"),
	Errors: Query.Tag("analyst-home-errors"),
}

/** The clock the page reads at: once per visit and once per Reload. */
export class ReadAnalystClock extends Query.Service<ReadAnalystClock>()("maple/ReadAnalystClock", {
	args: { orgId: Schema.String, visit: Schema.Number, refreshVersion: Schema.Number },
	success: Schema.Number,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() => Clock.currentTimeMillis)
}

/** `uptimeMonitors.list`, the read the Uptime tab makes. */
export class ListAnalystMonitors extends Query.Service<ListAnalystMonitors>()("maple/ListAnalystMonitors", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2UptimeMonitor),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AnalystHomeTag, AnalystReadTags.Monitors],
}) {
	static readonly layer = this.toLayer(() => Effect.mapError(listMonitors, toLoadFailure))
}

/** `slos.list` with every status, the read the SLOs tab makes. */
export class ListAnalystSlos extends Query.Service<ListAnalystSlos>()("maple/ListAnalystSlos", {
	args: { orgId: Schema.String },
	success: Schema.Array(SloRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AnalystHomeTag, AnalystReadTags.Slos],
}) {
	static readonly layer = this.toLayer(() => Effect.mapError(listSloRows, toLoadFailure))
}

/**
 * The Errors page's volume sort: `getErrorsByType` ranks the window's fingerprints, then
 * `errorIssues.list` reads exactly those open issues.
 */
export class ListTopErrors extends Query.Service<ListTopErrors>()("maple/ListAnalystTopErrors", {
	args: { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String },
	success: Schema.Array(TopError),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [AnalystHomeTag, AnalystReadTags.Errors],
}) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		Effect.gen(function* () {
			const ranked = yield* getErrorsByType({
				data: { startTime, endTime, limit: VOLUME_RANK_LIMIT },
			})
			const client = yield* MapleApiV2Client
			// The busiest may all be resolved or ignored: read on until enough open ones are found.
			const issues = yield* busiestMatches(
				ranked.data,
				(hashes) =>
					Effect.map(
						client.errorIssues.list({
							query: {
								limit: RANK_LOOKUP_LIMIT,
								state: "open",
								fingerprint_hash: Arr.join(hashes, ","),
							},
						}),
						(page) => page.data,
					),
				SECTION_ROWS,
			)
			return topErrorsOf(Arr.map(issues, errorIssueFromV2), ranked.data)
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}
