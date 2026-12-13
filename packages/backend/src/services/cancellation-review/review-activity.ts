import { OrgId } from "@maple/domain/http"
import { CH, formatWarehouseDateTime } from "@maple/query-engine"
import { DateTime, Duration, Context, Effect, Option, Redacted, Array as Arr, Number as Num } from "effect"
import { Env } from "@maple/backend/platform/Env"
import { ProductEventsIngestKey } from "@maple/infra/secrets"
import { ALERTING_SYSTEM_USER_ID, systemTenant } from "@maple/backend/services/auth/system-tenant"
import { AUDIT_ACCESS_ACTION_SUFFIXES, AuditLogService } from "@maple/backend/services/audit/AuditLogService"
import { DailySpendService } from "@maple/backend/services/billing/DailySpendService"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { WarehouseQueryService } from "@maple/backend/services/warehouse/WarehouseQueryService"
import {
	AUDIT_ENTRIES_SHOWN,
	SESSIONS_READ,
	SESSIONS_SHOWN,
	TRANSCRIPT_PAGES,
	TRANSCRIPT_PROBLEMS,
	auditEntryOf,
	digestSession,
} from "./evidence"
import { EVIDENCE_GRACE_MS } from "./evidence-input"
import { DAY_MS, WINDOW_DAYS, ingestWindow, summarizeIngest, summarizeVisits, visitsWindow } from "./snapshot"

const make = Effect.gen(function* () {
	const env = yield* Env
	const productEventsKey = yield* ProductEventsIngestKey
	const dailySpend = yield* DailySpendService
	const warehouse = yield* WarehouseQueryService
	const ingestKeys = yield* OrgIngestKeysService
	const auditLog = yield* AuditLogService
	const readIngest = (orgId: OrgId, atMs: number) => {
		const window = ingestWindow(atMs)
		return dailySpend
			.get(systemTenant(orgId, ALERTING_SYSTEM_USER_ID), { ...window, nowMs: atMs })
			.pipe(Effect.map((response) => summarizeIngest(response.days, atMs)))
	}

	/**
	 * The org Maple reports its own app usage under: whichever one owns the
	 * product-events key. The customer's page views and browser sessions live
	 * there, tagged with the customer's org as `GroupId`.
	 */
	const readOwnOrg = Effect.gen(function* () {
		const key = Option.orElse(productEventsKey, () => env.MAPLE_INGEST_KEY)
		if (Option.isNone(key)) return null
		const own = yield* ingestKeys.resolveIngestKey(Redacted.value(key.value))
		return Option.isNone(own) ? null : own.value.orgId
	})

	/** The org's people in Maple's own app, from the page views under Maple's org. */
	const readVisits = Effect.fn("CancellationReviewService.readVisits")(function* (
		orgId: OrgId,
		atMs: number,
		ownOrgId: OrgId | null,
	) {
		if (ownOrgId === null) return null
		const window = visitsWindow(atMs)
		const pageViews = (groupIds: Option.Option<ReadonlyArray<string>>, bucketSeconds: number) =>
			warehouse.compiledQuery(
				systemTenant(ownOrgId, ALERTING_SYSTEM_USER_ID),
				CH.compile(
					CH.productEventsTimeseriesQuery({
						metric: "users",
						sources: ["browser"],
						bucketSeconds,
						...Option.match(groupIds, {
							onNone: () => undefined,
							onSome: (groupIds) => ({ groupIds }),
						}),
					}),
					{
						orgId: ownOrgId,
						startTime: formatWarehouseDateTime(window.startMs),
						endTime: formatWarehouseDateTime(window.endMs),
						bucketSeconds,
					},
				),
				{ profile: "list", context: "cancellationReviewVisits" },
			)
		const rows = yield* pageViews(Option.some([orgId]), Duration.toSeconds(Duration.days(1)))
		if (rows.length === 0) {
			// No visits, or the wrong org: the key is configurable, and an org with no
			// page views from anyone is not the one the app reports to. Saying
			// "nobody opened the app" off that would be wrong for every review.
			const anyone = yield* pageViews(
				Option.none(),
				Duration.toSeconds(Duration.days(Num.multiply(WINDOW_DAYS, 2))),
			)
			if (anyone.length === 0) {
				yield* Effect.logWarning(
					"cancellation review found no app page views under the product-events key's org",
				)
				return null
			}
		}
		return summarizeVisits(
			Arr.map(rows, (row) => ({ dayMs: DateTime.toEpochMillis(row.bucket), users: row.value })),
			atMs,
		)
	})

	/**
	 * The org's browser sessions in Maple's own app up to the cancellation,
	 * newest first, the latest few with their last pages and problems.
	 */
	const readSessions = Effect.fn("CancellationReviewService.readSessions")(function* (
		orgId: OrgId,
		atMs: number,
		ownOrgId: OrgId | null,
	) {
		if (ownOrgId === null) return null
		const tenant = systemTenant(ownOrgId, ALERTING_SYSTEM_USER_ID)
		const rows = yield* warehouse.compiledQuery(
			tenant,
			// Read a few extra, to still show `SESSIONS_SHOWN` once bots are dropped.
			CH.compile(
				CH.sessionReplaysListQuery({ groupId: orgId, limit: Num.multiply(SESSIONS_SHOWN, 2) }),
				{
					orgId: ownOrgId,
					startTime: formatWarehouseDateTime(Num.subtract(atMs, Num.multiply(WINDOW_DAYS, DAY_MS))),
					// Up to the visit the org cancelled in; later visits are not why it left.
					endTime: formatWarehouseDateTime(Num.sum(atMs, EVIDENCE_GRACE_MS)),
				},
			),
			{ profile: "list", context: "cancellationReviewSessions" },
		)
		const transcript = (row: (typeof rows)[number], options: CH.SessionTranscriptOpts) =>
			warehouse
				.compiledQuery(
					tenant,
					CH.compile(
						CH.sessionTranscriptQuery({
							...options,
							newestFirst: true,
							startTime: row.startTime,
							...(row.endTime === null ? undefined : { endTime: row.endTime }),
						}),
						{ orgId: ownOrgId, sessionId: row.sessionId },
					),
					{ profile: "list", context: "cancellationReviewSessionEvents" },
				)
				.pipe(Effect.map((events) => Arr.reverse(events)))
		return yield* Effect.forEach(
			Arr.filter(rows, (row) => row.quality !== "bot").slice(0, SESSIONS_SHOWN),
			(row, index) =>
				index < SESSIONS_READ
					? Effect.all([
							transcript(row, { types: ["navigation"], limit: TRANSCRIPT_PAGES }),
							transcript(row, { errorsOnly: true, limit: TRANSCRIPT_PROBLEMS }),
						]).pipe(Effect.map(([pages, problems]) => digestSession(atMs, row, pages, problems)))
					: Effect.succeed(digestSession(atMs, row, [], [])),
			{ concurrency: 3 },
		)
	})

	/**
	 * The org's changes around the cancellation. Reads and tool calls are left
	 * out in the query, before the limit; the telemetry section counts them.
	 */
	const readAuditLog = (orgId: OrgId, atMs: number) =>
		auditLog
			.list(orgId, {
				sinceMs: Num.subtract(atMs, Num.multiply(WINDOW_DAYS, DAY_MS)),
				untilMs: Num.sum(atMs, EVIDENCE_GRACE_MS),
				excludeActionSuffixes: AUDIT_ACCESS_ACTION_SUFFIXES,
				limit: AUDIT_ENTRIES_SHOWN,
				offset: 0,
			})
			.pipe(Effect.map((entries) => Arr.map(entries, (entry) => auditEntryOf(atMs, entry))))

	return { readOwnOrg, readIngest, readVisits, readSessions, readAuditLog }
})

export class CancellationActivity extends Context.Service<CancellationActivity>()(
	"@maple/backend/services/CancellationActivity",
	{ make },
) {}
