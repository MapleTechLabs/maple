import type { MapleDb, MapleDbError } from "@maple/db/client"
import type {
	AwsFindingSource,
	CloudComplianceStatus,
	CloudFindingSeverity,
	CloudFindingSource,
	CloudFindingStatus,
	CloudServiceState,
	GcpFindingSource,
} from "@maple/domain/cloud-security"
import { IntegrationsPersistenceError } from "@maple/domain/http"
import {
	AwsConnections,
	type CloudSecurityFindingRow,
	CloudSecurityFindings,
	type CloudSecurityServiceStateRow,
	CloudSecurityServiceStates,
	GcpConnectors,
} from "@maple/db/tables"
import type {
	AwsAccountId,
	AwsConnectionId,
	AwsRegion,
	GcpConnectorId,
	GcpLocation,
	GcpProjectId,
	GcpResourceNumber,
	OrgId,
} from "@maple/primitives"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	Number as Num,
	Array as Arr,
	Context,
	Effect,
	Layer,
	Option,
	Record as Rec,
	Schema,
	String as Str,
	Struct,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { securityHubCompliance } from "./finding-read"

// Cloud findings at their latest version (the AWS `security` module's and the GCP connector's
// Security Command Center's), and the per-location service states the pollers keep their cursors
// in. Every read and write is pinned to one org.

/** Which connection a row belongs to. The provider decides which ids, accounts and locations fit. */
export type CloudConnectionRef =
	| { readonly provider: "aws"; readonly connectionId: AwsConnectionId }
	| { readonly provider: "gcp"; readonly connectionId: GcpConnectorId }
export type CloudConnectionId = CloudConnectionRef["connectionId"]

/** One feed's place: an AWS service in a region, or SCC at a location. */
export type CloudFeedPlace =
	| {
			readonly provider: "aws"
			readonly connectionId: AwsConnectionId
			readonly region: AwsRegion
			readonly source: AwsFindingSource
	  }
	| {
			readonly provider: "gcp"
			readonly connectionId: GcpConnectorId
			readonly securityGeneration: number
			readonly region: GcpLocation
			readonly source: GcpFindingSource
	  }

/** The account a finding is in: an AWS account, or the GCP project (organization, for org-level findings). */
type CloudFindingOwner =
	| (Extract<CloudFeedPlace, { provider: "aws" }> & { readonly accountId: AwsAccountId })
	| (Extract<CloudFeedPlace, { provider: "gcp" }> & {
			readonly accountId: GcpProjectId | GcpResourceNumber
	  })

/** A finding as a poll read it, before it is stamped with the sync time. */
export type CloudFindingWrite = CloudFindingOwner & CloudFindingBody & { readonly orgId: OrgId }

/** An AWS connection's finding: what the AWS poller and the EventBridge receiver write. */
export type AwsFindingWrite = Extract<CloudFindingWrite, { readonly provider: "aws" }>

/** What a finding says, whichever cloud reported it. */
export interface CloudFindingBody {
	readonly findingId: string
	readonly type: string
	readonly title: string
	readonly description: string | null
	readonly severity: CloudFindingSeverity
	readonly status: CloudFindingStatus
	readonly resourceType: string
	readonly resourceId: string
	readonly resourceName: string | null
	readonly occurrences: number
	readonly firstSeenAt: number
	readonly lastSeenAt: number
	readonly providerUpdatedAt: number
	/** When Maple first saw it closed; absent on a closed finding means now. */
	readonly closedAt?: number | null
	readonly detail: Record<string, unknown> | null
	/** Security Hub's control id, its standards' requirement ids and the check's result. */
	readonly securityControlId?: string | null
	readonly relatedRequirements?: ReadonlyArray<string>
	readonly complianceStatus?: CloudComplianceStatus | null
}

/** One service in one location of one connection. */
export type CloudFeedRef = CloudFeedPlace & { readonly orgId: OrgId }

/** A feed's state: a findings feed, or (AWS only) CloudTrail. */
export type CloudServiceStateWrite = (
	| CloudFeedPlace
	| {
			readonly provider: "aws"
			readonly connectionId: AwsConnectionId
			readonly region: AwsRegion
			readonly source: "cloudtrail"
	  }
) &
	CloudServiceStateBody & { readonly orgId: OrgId }

export interface CloudServiceStateBody {
	readonly state: CloudServiceState
	/** Moves the cursor; null keeps the stored one (a failed or empty poll). */
	readonly cursorAt: number | null
	/** The window size to start the next windowed read with; null keeps the stored one. */
	readonly windowMs: number | null
	readonly lastError: string | null
	readonly checkedAt: number
}

/** What the findings list narrows to. Absent filters match everything; `status` is required. */
export interface CloudFindingFilters {
	readonly status: CloudFindingStatus
	readonly severities?: ReadonlyArray<CloudFindingSeverity> | undefined
	readonly sources?: ReadonlyArray<CloudFindingSource> | undefined
	readonly providers?: ReadonlyArray<CloudFindingProvider> | undefined
	readonly accountId?: CloudFindingRow["accountId"] | undefined
	readonly region?: CloudFindingRow["region"] | undefined
	/** Matched case-insensitively against the title, type and resource id. */
	readonly search?: string | undefined
}

export interface CloudFindingPage {
	readonly limit: number
	readonly offset: number
}

type CloudFindingRow = CloudSecurityFindingRow
type CloudFindingProvider = CloudConnectionRef["provider"]

/** The primary key of one finding inside an org. */
export interface CloudFindingKey {
	readonly connectionId: CloudConnectionId
	readonly region: CloudFindingRow["region"]
	readonly source: CloudFindingSource
	readonly findingId: string
}

/** The owner columns a row carries: its connection id, and the same id in its provider's FK column. */
const ownerColumns = (owner: CloudConnectionRef) =>
	owner.provider === "aws"
		? {
				provider: owner.provider,
				connectionId: owner.connectionId,
				awsConnectionId: owner.connectionId,
				gcpConnectorId: null,
			}
		: {
				provider: owner.provider,
				connectionId: owner.connectionId,
				awsConnectionId: null,
				gcpConnectorId: owner.connectionId,
			}

/** Active findings counted by severity and by source. */
export interface CloudFindingSummary {
	readonly total: number
	readonly bySeverity: Readonly<Record<CloudFindingSeverity, number>>
	readonly bySource: Readonly<Record<CloudFindingSource, number>>
}

/** Sort rank: critical first. */
const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, info: 4 } as const satisfies Record<
	CloudFindingSeverity,
	number
>

/** Rows per INSERT: a finding carries a jsonb detail, and Postgres caps one statement's parameters. */
const UPSERT_CHUNK = 100

/** Never let a stale generation share a lock or compete for deduplication with a fresh one. */
const connectionKey = (row: CloudFindingWrite) =>
	`${row.orgId}\n${row.provider}\n${row.connectionId}\n${row.provider === "gcp" ? row.securityGeneration : ""}`

/** A lookup or locked write belongs to one connection even when the caller mixes providers. */
const connectionChunks = <A extends CloudFindingWrite>(rows: ReadonlyArray<A>) =>
	Arr.flatMap(Rec.values(Arr.groupBy(rows, connectionKey)), (group) =>
		group === undefined ? [] : Arr.chunksOf(group, UPSERT_CHUNK),
	)

/** How long after it closed a resolved finding is still refreshed by id, for a console reopen. */
const REOPEN_WINDOW_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60), 1000)

/** A closed finding is kept this long after Maple saw it close. */
export const CLOSED_FINDING_RETENTION_MS = Num.multiply(
	Num.multiply(Num.multiply(Num.multiply(90, 24), 60), 60),
	1000,
)

const toPersistenceError = makePersistenceErrorMapper(
	IntegrationsPersistenceError,
	"Cloud security findings are unavailable",
)

/** An open finding as the Compliance page reads it. */
export interface CloudComplianceFinding {
	readonly provider: CloudFindingProvider
	readonly connectionId: CloudConnectionId
	readonly region: CloudFindingRow["region"]
	readonly source: CloudFindingSource
	readonly findingId: string
	readonly type: string
	readonly title: string
	readonly severity: CloudFindingSeverity
	readonly securityControlId: string | null
	readonly relatedRequirements: ReadonlyArray<string>
}

/** A Security Hub control passing on `checks` active resources. */
export interface CloudPassedControl {
	readonly securityControlId: string
	readonly relatedRequirements: ReadonlyArray<string>
	readonly checks: number
}

/** Open findings sharing what compliance rules match on, counted in full. */
export interface CloudFailureCount {
	readonly source: CloudFindingSource
	readonly type: string
	readonly severity: CloudFindingSeverity
	readonly securityControlId: string | null
	readonly relatedRequirements: ReadonlyArray<string>
	readonly count: number
}

/** Open findings listed as compliance evidence at most, most severe first; the counts cover all. */
export const COMPLIANCE_FINDINGS_LIMIT = 5000

/** A Security Hub result kept as compliance evidence even when its finding is closed. */
const isComplianceEvidence = (status: CloudComplianceStatus | null | undefined): boolean =>
	status === "PASSED" || status === "FAILED"

/**
 * What fails a control: a Security Hub check whose result is FAILED, whatever its workflow status
 * (a check resolved or suppressed by hand still fails), and any other open finding. WARNING and
 * NOT_AVAILABLE results are no evidence either way.
 */
const failsCompliance = ($: PG.ColumnAccessor<typeof CloudSecurityFindings.columns>) =>
	PG.or($.complianceStatus.eq("FAILED"), PG.and($.complianceStatus.isNull(), $.status.eq("active")))

export interface CloudSecurityStoreApi {
	/** False if any submitted GCP generation expired, even when all its findings were filtered out. */
	readonly upsertFindings: (
		rows: ReadonlyArray<CloudFindingWrite>,
		syncedAt: number,
	) => Effect.Effect<boolean, IntegrationsPersistenceError>
	/** False if the GCP security generation expired before the state was recorded. */
	readonly recordServiceState: (
		state: CloudServiceStateWrite,
	) => Effect.Effect<boolean, IntegrationsPersistenceError>
	/** Marks a feed as receiving events. A feed the poller has not read yet is left to it. */
	readonly recordPush: (
		feed: CloudFeedRef,
		at: number,
	) => Effect.Effect<boolean, IntegrationsPersistenceError>
	readonly serviceStates: (
		orgId: OrgId,
		connectionId: CloudConnectionId,
	) => Effect.Effect<ReadonlyArray<CloudSecurityServiceStateRow>, IntegrationsPersistenceError>
	/** Whether the poller has read this region of the connection, so it reconciles what is stored there. */
	readonly knowsRegion: (
		orgId: OrgId,
		connectionId: CloudConnectionId,
		region: CloudFindingRow["region"],
	) => Effect.Effect<boolean, IntegrationsPersistenceError>
	/** Severity first, then the newest sighting. Reads one row past the page to tell if more follow. */
	readonly listFindings: (
		orgId: OrgId,
		filters: CloudFindingFilters,
		page: CloudFindingPage,
	) => Effect.Effect<
		{ readonly rows: ReadonlyArray<CloudSecurityFindingRow>; readonly hasMore: boolean },
		IntegrationsPersistenceError
	>
	readonly getFinding: (
		orgId: OrgId,
		key: CloudFindingKey,
	) => Effect.Effect<Option.Option<CloudSecurityFindingRow>, IntegrationsPersistenceError>
	readonly summary: (orgId: OrgId) => Effect.Effect<CloudFindingSummary, IntegrationsPersistenceError>
	/** Every service state across the org's connections. */
	readonly orgServiceStates: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyArray<CloudSecurityServiceStateRow>, IntegrationsPersistenceError>
	/**
	 * Findings of one feed synced before `syncedBefore`, oldest sync first, resolved ones included:
	 * a finding reopened in the console may not move its update time either.
	 */
	readonly staleIds: (
		feed: CloudFeedRef,
		syncedBefore: number,
		limit: number,
	) => Effect.Effect<ReadonlyArray<string>, IntegrationsPersistenceError>
	/** Marks the feed's open findings resolved: `only` those ids, or every one not in `except`. */
	readonly resolve: (
		feed: CloudFeedRef,
		ids: { readonly only: ReadonlyArray<string> } | { readonly except: ReadonlyArray<string> },
		at: number,
	) => Effect.Effect<number, IntegrationsPersistenceError>
	/** Failing findings counted, the most severe listed, and the Security Hub controls passing now. */
	readonly complianceRows: (orgId: OrgId) => Effect.Effect<
		{
			readonly failures: ReadonlyArray<CloudFailureCount>
			readonly findings: ReadonlyArray<CloudComplianceFinding>
			readonly passed: ReadonlyArray<CloudPassedControl>
		},
		IntegrationsPersistenceError
	>
	/** Deletes findings closed before `beforeMs` across the org, guarding GCP polls by generation. */
	readonly pruneClosed: (
		owner: OrgId | CloudFeedRef,
		beforeMs: number,
	) => Effect.Effect<number, IntegrationsPersistenceError>
	/**
	 * Fills the compliance columns of Security Hub rows stored before they existed from the kept
	 * detail, a few batches per call; returns the rows filled. Idempotent: a filled row is skipped.
	 */
	readonly backfillCompliance: (orgId: OrgId) => Effect.Effect<number, IntegrationsPersistenceError>
}

/** The ASFF `Compliance` a stored Security Hub detail keeps. */
const decodeStoredCompliance = Schema.decodeUnknownOption(
	Schema.Struct({
		compliance: Schema.Struct({
			SecurityControlId: Schema.optional(Schema.String),
			RelatedRequirements: Schema.optional(Schema.Array(Schema.Unknown)),
			Status: Schema.optional(Schema.String),
		}),
	}),
)

/** Rows one backfill batch reads, and batches per call: a poll does a bounded share of the work. */
export const COMPLIANCE_BACKFILL_BATCH = 500
export const COMPLIANCE_BACKFILL_BATCHES = 4

/** Run under the connection row lock in the transaction that turns its security module off.
 * A separate Database.execute would let cleanup commit independently of the module change. */
export const clearAwsSecurity = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	connectionId: AwsConnectionId,
	keepCloudtrail: boolean,
) {
	yield* db.run(
		PG.deleteFrom(CloudSecurityFindings).where(($) => [
			$.orgId.eq(orgId),
			$.provider.eq("aws"),
			$.connectionId.eq(connectionId),
		]),
	)
	yield* db.run(
		PG.deleteFrom(CloudSecurityServiceStates).where(($) => [
			$.orgId.eq(orgId),
			$.provider.eq("aws"),
			$.connectionId.eq(connectionId),
			...(keepCloudtrail ? [$.source.neq("cloudtrail")] : []),
		]),
	)
})

/** Run under the connector row lock in the transaction that advances its security generation.
 * A separate Database.execute would let cleanup commit independently of the flag change. */
export const clearGcpSecurity = Effect.fnUntraced(function* (
	db: MapleDb,
	orgId: OrgId,
	connectorId: GcpConnectorId,
) {
	yield* db.run(
		PG.deleteFrom(CloudSecurityFindings).where(($) => [
			$.orgId.eq(orgId),
			$.gcpConnectorId.eq(connectorId),
		]),
	)
	yield* db.run(
		PG.deleteFrom(CloudSecurityServiceStates).where(($) => [
			$.orgId.eq(orgId),
			$.gcpConnectorId.eq(connectorId),
		]),
	)
})

export class CloudSecurityStore extends Context.Service<CloudSecurityStore, CloudSecurityStoreApi>()(
	"@maple/backend/services/CloudSecurityStore",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "CloudSecurityStore", toPersistenceError)

			/** One finding's identity across orgs and connections. */
			const keyOf = (row: {
				readonly orgId: string
				readonly connectionId: string
				readonly region: string
				readonly source: string
				readonly findingId: string
			}) => `${row.orgId}\n${row.connectionId}\n${row.region}\n${row.source}\n${row.findingId}`

			/**
			 * The closed rows among `rows` that are stored already, with when each closed: a finding first
			 * seen closed is not kept, and one that closes now is stamped with this sync. A control result
			 * never seen open is kept as evidence, with no close time: a pass, or a failed check someone
			 * resolved or suppressed by hand, which still fails its control.
			 */
			const storedClosed = (rows: ReadonlyArray<CloudFindingWrite>, syncedAt: number) => {
				const closed = Arr.filter(rows, (row) => row.status !== "active")
				return Effect.map(
					Effect.forEach(connectionChunks(closed), (chunk) =>
						dbExecute((db) =>
							db.run(
								PG.from(CloudSecurityFindings)
									.select(($) => ({
										orgId: $.orgId,
										connectionId: $.connectionId,
										region: $.region,
										source: $.source,
										findingId: $.findingId,
										status: $.status,
										closedAt: $.closedAt,
									}))
									.where(($) => [
										$.orgId.eq(chunk[0].orgId),
										$.connectionId.eq(chunk[0].connectionId),
										PG.inList(
											$.findingId,
											Arr.map(chunk, (row) => row.findingId),
										),
									]),
							),
						),
					),
					(found) => {
						const stored = new Map(
							Arr.map(Arr.flatten(found), (row) => [keyOf(row), row] as const),
						)
						return Arr.flatMap(closed, (row) => {
							const existing = stored.get(keyOf(row))
							if (existing === undefined)
								return isComplianceEvidence(row.complianceStatus)
									? [{ ...row, closedAt: null }]
									: []
							// Stored closed with no close time: evidence that was never open, and still is not.
							const closedAt = existing.status === "active" ? syncedAt : existing.closedAt
							return [{ ...row, closedAt }]
						})
					},
				)
			}

			// Disabling security locks the connection/connector before clearing findings and feed states.
			// Check enablement under that same lock so in-flight polls cannot repopulate cleared rows,
			// and for GCP check the generation so a later re-enable cannot revive old work.
			const writeForConnection = <A>(
				owner: CloudFeedRef | CloudServiceStateWrite,
				write: (db: MapleDb) => Effect.Effect<A, MapleDbError>,
			): Effect.Effect<A | null, IntegrationsPersistenceError> => {
				if (owner.provider === "aws") {
					const requiredModule = owner.source === "cloudtrail" ? "audit" : "security"
					return dbExecute((db) =>
						db.transaction(
							Effect.gen(function* () {
								const [connection] = yield* db.run(
									PG.from(AwsConnections)
										.select(($) => ({ orgId: $.orgId, modules: $.modules }))
										.where(($) => [$.id.eq(owner.connectionId)])
										.limit(1)
										.forShare(),
								)
								if (connection === undefined) return { _tag: "skipped" as const }
								if (connection.orgId !== owner.orgId) return { _tag: "wrong_org" as const }
								if (!Arr.contains(connection.modules, requiredModule)) {
									return { _tag: "skipped" as const }
								}
								return { _tag: "written" as const, value: yield* write(db) }
							}),
						),
					).pipe(
						Effect.flatMap((outcome) => {
							if (outcome._tag === "wrong_org") {
								return Effect.fail(
									new IntegrationsPersistenceError({
										message: "Cloud security connection belongs to another organization",
									}),
								)
							}
							return Effect.succeed(outcome._tag === "written" ? outcome.value : null)
						}),
					)
				}
				return dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const [enabled] = yield* db.run(
								PG.from(GcpConnectors)
									.select("id")
									.where(($) => [
										$.orgId.eq(owner.orgId),
										$.id.eq(owner.connectionId),
										$.securityEnabled.eq(true),
										$.securityGeneration.eq(owner.securityGeneration),
									])
									.limit(1)
									.forShare(),
							)
							if (enabled === undefined) return null
							return yield* write(db)
						}),
					),
				)
			}

			const upsertFindings = Effect.fn("CloudSecurityStore.upsertFindings")(function* (
				rows: ReadonlyArray<CloudFindingWrite>,
				syncedAt: number,
			) {
				// One row per finding, its newest version: Postgres refuses an upsert that names a key twice.
				const newest = new Map<string, CloudFindingWrite>()
				Arr.forEach(rows, (row) => {
					const key = `${connectionKey(row)}\n${row.region}\n${row.source}\n${row.findingId}`
					const seen = newest.get(key)
					if (seen === undefined || seen.providerUpdatedAt <= row.providerUpdatedAt)
						newest.set(key, row)
				})
				const unique = Arr.fromIterable(newest.values())
				const closed = yield* storedClosed(unique, syncedAt)
				const kept = Arr.appendAll(
					Arr.map(
						Arr.filter(unique, (row) => row.status === "active"),
						(row) => ({ ...row, closedAt: null }),
					),
					closed,
				)
				yield* Effect.annotateCurrentSpan({
					"maple.cloud_security.findings": rows.length,
					"maple.cloud_security.findings_kept": kept.length,
				})
				const accepted = yield* Effect.forEach(connectionChunks(kept), (chunk) =>
					writeForConnection(chunk[0], (db) =>
						db.run(
							PG.insertInto(CloudSecurityFindings)
								.values(
									// Each kept row has its close time set: null while open or for evidence.
									Arr.map(chunk, (row) => ({
										...(row.provider === "gcp"
											? Struct.omit(row, ["securityGeneration"])
											: row),
										...ownerColumns(row),
										securityControlId: row.securityControlId ?? null,
										relatedRequirements: row.relatedRequirements ?? [],
										complianceStatus: row.complianceStatus ?? null,
										closedAt: row.closedAt,
										syncedAt,
									})),
								)
								.onConflictDoUpdate({
									target: ["orgId", "connectionId", "region", "source", "findingId"],
									// Every column from the new version but closed_at: the first time Maple saw the
									// finding close stands while it stays closed, and the caller's (null) applies on reopen.
									set: ($, excluded) => ({
										// Repairs a row an older writer stored without its owner column.
										awsConnectionId: excluded.awsConnectionId,
										gcpConnectorId: excluded.gcpConnectorId,
										accountId: excluded.accountId,
										type: excluded.type,
										title: excluded.title,
										description: excluded.description,
										severity: excluded.severity,
										status: excluded.status,
										resourceType: excluded.resourceType,
										resourceId: excluded.resourceId,
										resourceName: excluded.resourceName,
										occurrences: excluded.occurrences,
										firstSeenAt: excluded.firstSeenAt,
										lastSeenAt: excluded.lastSeenAt,
										providerUpdatedAt: excluded.providerUpdatedAt,
										detail: excluded.detail,
										securityControlId: excluded.securityControlId,
										relatedRequirements: excluded.relatedRequirements,
										complianceStatus: excluded.complianceStatus,
										syncedAt: excluded.syncedAt,
										closedAt: PG.caseWhen(
											[[excluded.status.eq("active"), excluded.closedAt]],
											PG.coalesce($.closedAt, excluded.closedAt),
										),
									}),
									// An older version read late never replaces a newer one; the same time does,
									// since a console change can leave the service's update time alone.
									where: (existing, excluded) =>
										existing.providerUpdatedAt.lte(excluded.providerUpdatedAt),
								}),
						),
					),
				)
				if (Arr.some(accepted, (result) => result === null)) return false
				if (kept.length === unique.length) return true
				// A first-seen closed finding can leave its connection with no INSERT to guard.
				const unchecked = new Map<string, CloudFindingWrite>()
				Arr.forEach(unique, (row) => {
					unchecked.set(connectionKey(row), row)
				})
				Arr.forEach(kept, (row) => unchecked.delete(connectionKey(row)))
				const checks = yield* Effect.forEach(unchecked.values(), (row) =>
					writeForConnection(row, () => Effect.void),
				)
				return Arr.every(checks, (result) => result !== null)
			})

			const recordServiceState = Effect.fn("CloudSecurityStore.recordServiceState")(function* (
				state: CloudServiceStateWrite,
			) {
				const base = { state: state.state, lastError: state.lastError, checkedAt: state.checkedAt }
				const withCursor = state.cursorAt === null ? base : { ...base, cursorAt: state.cursorAt }
				const values =
					state.windowMs === null ? withCursor : { ...withCursor, windowMs: state.windowMs }
				const result = yield* writeForConnection(state, (db) =>
					db.run(
						PG.insertInto(CloudSecurityServiceStates)
							.values({
								orgId: state.orgId,
								...ownerColumns(state),
								region: state.region,
								source: state.source,
								...values,
							})
							.onConflictDoUpdate({
								target: ["orgId", "connectionId", "region", "source"],
								set: values,
							}),
					),
				)
				return result !== null
			})

			const recordPush = Effect.fn("CloudSecurityStore.recordPush")(function* (
				feed: CloudFeedRef,
				at: number,
			) {
				const result = yield* writeForConnection(feed, (db) =>
					db.run(
						PG.update(CloudSecurityServiceStates)
							.set({ pushedAt: at })
							.where(($) => [
								$.orgId.eq(feed.orgId),
								$.connectionId.eq(feed.connectionId),
								$.region.eq(feed.region),
								$.source.eq(feed.source),
							]),
					),
				)
				return result !== null
			})

			const serviceStates = Effect.fn("CloudSecurityStore.serviceStates")(function* (
				orgId: OrgId,
				connectionId: CloudConnectionId,
			) {
				return yield* dbExecute((db) =>
					db.run(
						PG.from(CloudSecurityServiceStates)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.connectionId.eq(connectionId)]),
					),
				)
			})

			const knowsRegion = Effect.fn("CloudSecurityStore.knowsRegion")(function* (
				orgId: OrgId,
				connectionId: CloudConnectionId,
				region: CloudFindingRow["region"],
			) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(CloudSecurityServiceStates)
							.select(($) => ({ source: $.source }))
							.where(($) => [
								$.orgId.eq(orgId),
								$.connectionId.eq(connectionId),
								$.region.eq(region),
							])
							.limit(1),
					),
				)
				return rows.length > 0
			})

			const staleIds = Effect.fn("CloudSecurityStore.staleIds")(function* (
				feed: CloudFeedRef,
				syncedBefore: number,
				limit: number,
			) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(CloudSecurityFindings)
							.select(($) => ({ findingId: $.findingId }))
							.where(($) => [
								$.orgId.eq(feed.orgId),
								$.connectionId.eq(feed.connectionId),
								$.region.eq(feed.region),
								$.source.eq(feed.source),
								$.syncedAt.lt(syncedBefore),
								// A resolved finding is rechecked for a week after it closed, for a console reopen.
								PG.or(
									$.status.neq("resolved"),
									$.closedAt.gte(Num.subtract(syncedBefore, REOPEN_WINDOW_MS)),
								),
							])
							.orderBy(($) => [[$.syncedAt, "asc"]])
							.limit(limit),
					),
				)
				return Arr.map(rows, (row) => row.findingId)
			})

			const resolve = Effect.fn("CloudSecurityStore.resolve")(function* (
				feed: CloudFeedRef,
				ids: { readonly only: ReadonlyArray<string> } | { readonly except: ReadonlyArray<string> },
				at: number,
			) {
				if ("only" in ids && ids.only.length === 0) return 0
				const resolved = yield* writeForConnection(feed, (db) =>
					Effect.gen(function* () {
						// An open finding closes now; an archived one keeps the time it closed. Not the provider
						// time either: the service may still report this finding, at its own time.
						const resolveWhere = (
							from: "active" | "archived" | "resolved",
							set: { readonly closedAt?: number },
						) =>
							db.run(
								PG.update(CloudSecurityFindings)
									.set({ status: "resolved", complianceStatus: null, syncedAt: at, ...set })
									.where(($) => [
										$.orgId.eq(feed.orgId),
										$.connectionId.eq(feed.connectionId),
										$.region.eq(feed.region),
										$.source.eq(feed.source),
										$.status.eq(from),
										// A finding an event stored after the read began is newer than what the read saw.
										$.syncedAt.lt(at),
										...("only" in ids
											? [PG.inList($.findingId, ids.only)]
											: ids.except.length === 0
												? []
												: [PG.notInList($.findingId, ids.except)]),
									])
									.returning(($) => ({ findingId: $.findingId })),
							)
						const opened = yield* resolveWhere("active", { closedAt: at })
						const archived = yield* resolveWhere("archived", {})
						// Checked and still gone: a resolved row moves to the back of the recheck queue.
						if ("only" in ids) yield* resolveWhere("resolved", {})
						return Num.sum(opened.length, archived.length)
					}),
				)
				return resolved ?? 0
			})

			const pruneClosed = Effect.fn("CloudSecurityStore.pruneClosed")(function* (
				owner: OrgId | CloudFeedRef,
				beforeMs: number,
			) {
				const orgId = typeof owner === "string" ? owner : owner.orgId
				const remove = (db: MapleDb) =>
					db.run(
						PG.deleteFrom(CloudSecurityFindings)
							.where(($) => [
								$.orgId.eq(orgId),
								$.status.neq("active"),
								// A control result is refreshed while its check runs, whenever it closed: it
								// goes once no read has refreshed it for as long. So does evidence never open.
								PG.or(
									PG.and(
										PG.or(
											$.complianceStatus.isNull(),
											$.complianceStatus.notIn("PASSED", "FAILED"),
										),
										$.closedAt.lt(beforeMs),
									),
									PG.and(
										PG.or(
											$.complianceStatus.in_("PASSED", "FAILED"),
											$.closedAt.isNull(),
										),
										$.syncedAt.lt(beforeMs),
									),
								),
							])
							.returning(($) => ({ findingId: $.findingId })),
					)
				const deleted = yield* typeof owner === "string"
					? dbExecute(remove)
					: writeForConnection(owner, remove)
				return deleted?.length ?? 0
			})

			const backfillBatch = (orgId: OrgId) =>
				Effect.gen(function* () {
					const rows = yield* dbExecute((db) =>
						db.run(
							PG.from(CloudSecurityFindings)
								.select(($) => ({
									findingId: $.findingId,
									status: $.status,
									detail: $.detail,
								}))
								.where(($) => [
									$.orgId.eq(orgId),
									$.source.eq("securityhub"),
									$.securityControlId.isNull(),
									PG.sql
										.cond`jsonb_typeof(${$.detail} -> 'compliance' -> 'SecurityControlId') = 'string' and ${$.detail} -> 'compliance' ->> 'SecurityControlId' <> ''`,
								])
								.limit(COMPLIANCE_BACKFILL_BATCH),
						),
					)
					// The detail keeps no record or workflow state: a closed row's result is left unset,
					// and the Security Hub re-read fills it if the check still runs.
					const filled = Arr.map(rows, (row) => {
						const compliance = Option.match(decodeStoredCompliance(row.detail), {
							onNone: () => undefined,
							onSome: (detail) => detail.compliance,
						})
						const read = securityHubCompliance({
							recordState: row.status === "active" ? "ACTIVE" : "ARCHIVED",
							securityControlId: compliance?.SecurityControlId,
							relatedRequirements: compliance?.RelatedRequirements,
							status: compliance?.Status,
						})
						return { findingId: row.findingId, ...read }
					})
					const groups = Rec.values(
						Arr.groupBy(filled, (row) =>
							Arr.join(
								[row.securityControlId ?? "", row.status ?? "", ...row.relatedRequirements],
								"\u0000",
							),
						),
					)
					yield* Effect.forEach(
						groups,
						(group) => {
							const first = group[0]
							if (first === undefined || first.securityControlId === null) return Effect.void
							return dbExecute((db) =>
								db.run(
									PG.update(CloudSecurityFindings)
										.set({
											securityControlId: first.securityControlId,
											relatedRequirements: first.relatedRequirements,
											complianceStatus: first.status,
										})
										.where(($) => [
											$.orgId.eq(orgId),
											$.source.eq("securityhub"),
											$.securityControlId.isNull(),
											PG.inList(
												$.findingId,
												Arr.map(group, (row) => row.findingId),
											),
										]),
								),
							)
						},
						{ discard: true },
					)
					return rows.length
				})

			const backfillCompliance = Effect.fn("CloudSecurityStore.backfillCompliance")(function* (
				orgId: OrgId,
			) {
				const go = (
					batch: number,
					total: number,
				): Effect.Effect<number, IntegrationsPersistenceError> =>
					Effect.flatMap(backfillBatch(orgId), (read) =>
						read === COMPLIANCE_BACKFILL_BATCH &&
						Num.increment(batch) < COMPLIANCE_BACKFILL_BATCHES
							? go(Num.increment(batch), Num.sum(total, read))
							: Effect.succeed(Num.sum(total, read)),
					)
				const filled = yield* go(0, 0)
				yield* Effect.annotateCurrentSpan({
					"tenant.orgId": orgId,
					"maple.cloud_security.backfilled": filled,
				})
				return filled
			})

			const listFindings = Effect.fn("CloudSecurityStore.listFindings")(function* (
				orgId: OrgId,
				filters: CloudFindingFilters,
				page: CloudFindingPage,
			) {
				yield* Effect.annotateCurrentSpan({
					"tenant.orgId": orgId,
					"maple.cloud_security.status": filters.status,
				})
				const search = filters.search === undefined ? "" : Str.trim(filters.search)
				const pattern = search === "" ? undefined : `%${PG.escapeLike(search)}%`
				const severities = filters.severities ?? []
				const sources = filters.sources ?? []
				const providers = filters.providers ?? []
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(CloudSecurityFindings)
							.select()
							.where(($) => [
								$.orgId.eq(orgId),
								$.status.eq(filters.status),
								// A closed row with no close time is passed-control evidence, never a finding.
								PG.or($.status.eq("active"), $.closedAt.isNotNull()),
								Arr.isReadonlyArrayNonEmpty(severities)
									? $.severity.in_(...severities)
									: undefined,
								Arr.isReadonlyArrayNonEmpty(sources) ? $.source.in_(...sources) : undefined,
								Arr.isReadonlyArrayNonEmpty(providers)
									? $.provider.in_(...providers)
									: undefined,
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(filters.accountId), (accountId) =>
										$.accountId.eq(accountId),
									),
								),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(filters.region), (region) =>
										$.region.eq(region),
									),
								),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(pattern), (pattern) =>
										PG.or(
											$.title.ilike(pattern),
											$.type.ilike(pattern),
											$.resourceId.ilike(pattern),
										),
									),
								),
							])
							.orderBy(($) => [
								[
									PG.caseWhen(
										[
											[$.severity.eq("critical"), PG.lit(SEVERITY_RANK.critical)],
											[$.severity.eq("high"), PG.lit(SEVERITY_RANK.high)],
											[$.severity.eq("medium"), PG.lit(SEVERITY_RANK.medium)],
											[$.severity.eq("low"), PG.lit(SEVERITY_RANK.low)],
										],
										PG.lit(SEVERITY_RANK.info),
									),
									"asc",
								],
								[$.lastSeenAt, "desc"],
								[$.findingId, "asc"],
								[$.connectionId, "asc"],
								[$.region, "asc"],
								[$.source, "asc"],
							])
							.limit(Num.increment(page.limit))
							.offset(page.offset),
					),
				)
				yield* Effect.annotateCurrentSpan("result.rowCount", rows.length)
				return { rows: Arr.take(rows, page.limit), hasMore: rows.length > page.limit }
			})

			const getFinding = Effect.fn("CloudSecurityStore.getFinding")(function* (
				orgId: OrgId,
				key: CloudFindingKey,
			) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(CloudSecurityFindings)
							.select()
							.where(($) => [
								$.orgId.eq(orgId),
								$.connectionId.eq(key.connectionId),
								$.region.eq(key.region),
								$.source.eq(key.source),
								$.findingId.eq(key.findingId),
							])
							.limit(1),
					),
				)
				return Option.fromUndefinedOr(rows[0])
			})

			const summary = Effect.fn("CloudSecurityStore.summary")(function* (orgId: OrgId) {
				const groups = yield* dbExecute((db) =>
					db.run(
						PG.from(CloudSecurityFindings)
							.select(($) => ({ severity: $.severity, source: $.source, findings: PG.count() }))
							.where(($) => [$.orgId.eq(orgId), $.status.eq("active")])
							.groupBy("severity", "source"),
					),
				)
				const bySeverity = { critical: 0, high: 0, medium: 0, low: 0, info: 0 }
				const bySource = {
					guardduty: 0,
					securityhub: 0,
					inspector: 0,
					access_analyzer: 0,
					security_command_center: 0,
				}
				const total = Arr.reduce(groups, 0, (sum, group) => {
					const findings = Number(group.findings)
					bySeverity[group.severity] = Num.sum(bySeverity[group.severity], findings)
					bySource[group.source] = Num.sum(bySource[group.source], findings)
					return Num.sum(sum, findings)
				})
				return { total, bySeverity, bySource } satisfies CloudFindingSummary
			})

			const complianceRows = Effect.fn("CloudSecurityStore.complianceRows")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan("tenant.orgId", orgId)
				const [failures, findings, passed] = yield* Effect.all(
					[
						dbExecute((db) =>
							db.run(
								PG.from(CloudSecurityFindings)
									.select(($) => ({
										source: $.source,
										type: $.type,
										severity: $.severity,
										securityControlId: $.securityControlId,
										relatedRequirements: $.relatedRequirements,
										count: PG.count(),
									}))
									.where(($) => [$.orgId.eq(orgId), failsCompliance($)])
									.groupBy(
										"source",
										"type",
										"severity",
										"securityControlId",
										"relatedRequirements",
									),
							),
						),
						dbExecute((db) =>
							db.run(
								PG.from(CloudSecurityFindings)
									.select(($) => ({
										provider: $.provider,
										connectionId: $.connectionId,
										region: $.region,
										source: $.source,
										findingId: $.findingId,
										type: $.type,
										title: $.title,
										severity: $.severity,
										securityControlId: $.securityControlId,
										relatedRequirements: $.relatedRequirements,
									}))
									.where(($) => [$.orgId.eq(orgId), failsCompliance($)])
									.orderBy(($) => [
										[
											PG.caseWhen(
												[
													[
														$.severity.eq("critical"),
														PG.lit(SEVERITY_RANK.critical),
													],
													[$.severity.eq("high"), PG.lit(SEVERITY_RANK.high)],
													[$.severity.eq("medium"), PG.lit(SEVERITY_RANK.medium)],
													[$.severity.eq("low"), PG.lit(SEVERITY_RANK.low)],
												],
												PG.lit(SEVERITY_RANK.info),
											),
											"asc",
										],
										[$.lastSeenAt, "desc"],
									])
									.limit(COMPLIANCE_FINDINGS_LIMIT),
							),
						),
						// By the check's result alone, so the partial index on PASSED rows serves it.
						dbExecute((db) =>
							db.run(
								PG.from(CloudSecurityFindings)
									.select(($) => ({
										securityControlId: $.securityControlId,
										relatedRequirements: $.relatedRequirements,
										checks: PG.count(),
									}))
									.where(($) => [
										$.orgId.eq(orgId),
										$.complianceStatus.eq("PASSED"),
										$.securityControlId.isNotNull(),
									])
									.groupBy("securityControlId", "relatedRequirements"),
							),
						),
					],
					{ concurrency: 3 },
				)
				yield* Effect.annotateCurrentSpan({
					"maple.cloud_security.failure_groups": failures.length,
					"maple.cloud_security.findings": findings.length,
					"maple.cloud_security.passed_controls": passed.length,
				})
				return {
					failures: Arr.map(failures, (row) => ({ ...row, count: Number(row.count) })),
					findings,
					passed: Arr.flatMap(passed, (row) =>
						row.securityControlId === null
							? []
							: [
									{
										securityControlId: row.securityControlId,
										relatedRequirements: row.relatedRequirements,
										checks: Number(row.checks),
									},
								],
					),
				}
			})

			const orgServiceStates = Effect.fn("CloudSecurityStore.orgServiceStates")(function* (
				orgId: OrgId,
			) {
				return yield* dbExecute((db) =>
					db.run(
						PG.from(CloudSecurityServiceStates)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["source", "asc"], ["region", "asc"]),
					),
				)
			})

			return {
				upsertFindings,
				recordServiceState,
				recordPush,
				serviceStates,
				knowsRegion,
				listFindings,
				getFinding,
				summary,
				orgServiceStates,
				complianceRows,
				staleIds,
				resolve,
				pruneClosed,
				backfillCompliance,
			} satisfies CloudSecurityStoreApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make)
}
