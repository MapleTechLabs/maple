/**
 * Pulls every security-module AWS connection's findings from GuardDuty, Security Hub, Inspector and
 * IAM Access Analyzer, region by region, into `CloudSecurityStore`. Maple assumes the connection's
 * role with its own OIDC token and keeps no credential.
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import { type AwsConnectionRow, AwsConnections } from "@maple/db/tables"
import {
	awsConnectionResourceNames,
	awsModuleGranted,
	awsOidcIssuer,
	awsOidcSubject,
	awsRoleArn,
} from "@maple/domain/aws"
import {
	AwsSecurityFeed,
	type CloudServiceState,
	CLOUD_SECURITY_PUSH_ALIVE_MS,
} from "@maple/domain/cloud-security"
import type { IntegrationsPersistenceError } from "@maple/domain/http"
import { IntegrationsPersistenceError as PersistenceError } from "@maple/domain/http"
import { type AwsModule, AwsRegion } from "@maple/primitives"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Order,
	Random,
	Schema,
} from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"
import { readAwsOidcConfig } from "@maple/backend-integrations/aws/config"
import { type AwsApiError, assumeRole } from "@maple/backend-integrations/aws/api"
import { type AwsOidcSigner, makeAwsOidcSigner } from "@maple/backend-integrations/aws/oidc"
import { pollFleet } from "@maple/backend-integrations/poll-fleet"
import { AuditTrailService } from "@maple/backend-core/audit-trail/AuditTrailService"
import type { FindingRead } from "./aws-security-readers"
import { CLOSED_FINDING_RETENTION_MS, CloudSecurityStore } from "./CloudSecurityStore"

// The SDK modules of four services are large: they load with the first poll, not with the Worker.
const readers = Effect.promise(() => import("./aws-security-readers"))

/** A service found off, or refused, in a region is asked again after this long, not every tick. */
export const NOT_ENABLED_RECHECK_MS = Num.multiply(Num.multiply(60, 60), 1000)
/** A findings feed whose events arrive is still read this often, for what an event missed. */
export const PUSHED_POLL_MS = Num.multiply(Num.multiply(30, 60), 1000)
/** An open finding not synced for this long is refreshed by id: a console change may not touch its update time. */
export const RECONCILE_AFTER_MS = Num.multiply(Num.multiply(60, 60), 1000)
/** Findings one feed refreshes by id per poll. */
const RECONCILE_BATCH = 100
/** Reads one connection runs at once, and connections polled at once: four fetches, under the Worker's six. */
const READ_CONCURRENCY = 2
const CONNECTION_CONCURRENCY = 2
/** A tick stops starting reads after this long, inside the lane's 270 s; the rest wait for the next one. */
export const TICK_BUDGET_MS = Num.multiply(200, 1000)
const FALLBACK_REGION = Schema.decodeSync(AwsRegion)("us-east-1")
const isAwsRegion = Schema.is(AwsRegion)
const isAwsFeed = Schema.is(AwsSecurityFeed)
const isAwsState = <S extends { readonly region: string; readonly source: string }>(
	state: S,
): state is S & { readonly region: AwsRegion; readonly source: AwsSecurityFeed } =>
	isAwsRegion(state.region) && isAwsFeed(state.source)

export interface AwsSecurityPollSummary {
	readonly connections: number
	readonly failedConnections: number
	readonly reads: number
	readonly findings: number
	readonly auditEvents: number
}

interface ConnectionPoll {
	readonly reads: number
	readonly findings: number
	readonly auditEvents: number
	readonly failed: boolean
}

interface FeedPoll {
	readonly read: boolean
	readonly findings: number
	readonly auditEvents: number
}

export interface AwsSecurityFindingsServiceApi {
	readonly pollAll: Effect.Effect<AwsSecurityPollSummary, IntegrationsPersistenceError>
	/** Single-connection poll for the Effect Cluster `IntegrationPollerEntity`. Returns `false` when gone/ineligible. */
	readonly pollConnectionById: (
		connectionId: AwsConnectionRow["id"],
	) => Effect.Effect<{ readonly active: boolean }, IntegrationsPersistenceError>
}

/** A role that cannot be assumed fails the connection's poll; the connection check reports why. */
class AssumeFailed extends Schema.TaggedError<AssumeFailed>()("@maple/backend/cloud-security/AssumeFailed", {
	message: Schema.String,
}) {}

const toPersistenceError = makePersistenceErrorMapper(PersistenceError, "AWS connections are unavailable")

export class AwsSecurityFindingsService extends Context.Service<
	AwsSecurityFindingsService,
	AwsSecurityFindingsServiceApi
>()("@maple/backend/services/AwsSecurityFindingsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const awsConfig = yield* readAwsOidcConfig
		const httpClient = yield* HttpClient.HttpClient
		const store = yield* CloudSecurityStore
		const auditTrail = yield* AuditTrailService
		const dbExecute = makeDbExecute(database, "AwsSecurityFindingsService", toPersistenceError)

		// Without a usable key no role can be assumed, and nothing is polled.
		const signer: AwsOidcSigner | undefined = yield* Option.match(awsConfig.MAPLE_AWS_OIDC_SIGNING_KEY, {
			onNone: () => Effect.undefined,
			onSome: (key) =>
				makeAwsOidcSigner(awsOidcIssuer(awsConfig.MAPLE_API_BASE_URL), key).pipe(
					Effect.catchTag("@maple/backend/integrations/AwsOidcKeyError", (error) =>
						Effect.logWarning(`AWS security findings disabled: ${error.message}`).pipe(
							Effect.as(undefined),
						),
					),
				),
		})

		const sessionOf = (signerKey: AwsOidcSigner, row: AwsConnectionRow) =>
			Effect.gen(function* () {
				const names = awsConnectionResourceNames(row.id)
				const token = yield* Clock.currentTimeMillis.pipe(
					Effect.flatMap((issuedAt) => signerKey.mint(awsOidcSubject(row.id), issuedAt)),
					Effect.mapError((error) => new AssumeFailed({ message: error.message })),
				)
				return yield* assumeRole(httpClient, token, {
					roleArn: awsRoleArn(row.accountId, names.roleName),
					roleName: names.roleName,
					sessionName: names.sessionName,
				}).pipe(Effect.mapError((error: AwsApiError) => new AssumeFailed({ message: error.message })))
			})

		const pollConnection = Effect.fn("AwsSecurityFindingsService.pollConnection")(function* (
			signerKey: AwsOidcSigner,
			row: AwsConnectionRow,
			feeds: ReadonlyArray<AwsSecurityFeed>,
			deadlineMs: number,
		) {
			yield* Effect.annotateCurrentSpan({
				"tenant.orgId": row.orgId,
				"maple.aws.connection_id": row.id,
			})
			// Past the tick's budget: not even the role is assumed; the next tick starts with it.
			if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
				yield* Effect.annotateCurrentSpan("maple.cloud_security.deferred_connection", true)
				return { reads: 0, findings: 0, auditEvents: 0, failed: false } satisfies ConnectionPoll
			}
			const { enabledRegions, readCloudTrail, readSource, refreshFindings } = yield* readers
			const session = yield* sessionOf(signerKey, row)
			// The AWS connection's rows only ever hold AWS regions and feeds; the store's union says either cloud.
			const stored = yield* store.serviceStates(row.orgId, row.id)
			const states = Arr.filter(stored, isAwsState)
			// A role from an old stack may not list regions: read the ones read before, or the stack's.
			const regions = yield* enabledRegions(httpClient, session).pipe(
				Effect.catchTag("@maple/backend/cloud-security/AwsSecurityReadError", (error) =>
					Effect.logWarning("AWS ListRegions failed; polling known regions").pipe(
						Effect.annotateLogs({ error: error.message, orgId: row.orgId, connectionId: row.id }),
						Effect.as(
							Arr.match(Arr.dedupe(Arr.map(states, (state) => state.region)), {
								onEmpty: () => [FALLBACK_REGION],
								onNonEmpty: (known) => known,
							}),
						),
					),
				),
			)
			const now = yield* Clock.currentTimeMillis
			const stateOf = (region: AwsRegion, source: AwsSecurityFeed) =>
				Arr.findFirst(states, (state) => state.region === region && state.source === source)
			const checkedAtOf = (region: AwsRegion, source: AwsSecurityFeed) =>
				Option.match(stateOf(region, source), { onNone: () => 0, onSome: (state) => state.checkedAt })
			// Least recently read first, so a tick cut short by its budget rotates through every feed.
			const due = Arr.sort(
				Arr.filter(
					Arr.flatMap(regions, (region) => Arr.map(feeds, (source) => ({ region, source }))),
					({ region, source }) =>
						Option.match(stateOf(region, source), {
							onNone: () => true,
							onSome: (state) => {
								if (state.state === "not_enabled" || state.state === "denied")
									return Num.subtract(now, state.checkedAt) >= NOT_ENABLED_RECHECK_MS
								// Events carry this feed's changes: the poll only reconciles what one missed. A read
								// that is catching up or failing keeps going every tick, events or not.
								const pushed =
									state.state === "enabled" &&
									state.lastError === null &&
									state.pushedAt !== null &&
									Num.subtract(now, state.pushedAt) <= CLOUD_SECURITY_PUSH_ALIVE_MS
								return !pushed || Num.subtract(now, state.checkedAt) >= PUSHED_POLL_MS
							},
						}),
				),
				Order.mapInput(Order.Number, (feed: { region: AwsRegion; source: AwsSecurityFeed }) =>
					checkedAtOf(feed.region, feed.source),
				),
			)
			const polls = yield* Effect.forEach(
				due,
				({ region, source }) =>
					Effect.gen(function* () {
						if ((yield* Clock.currentTimeMillis) >= deadlineMs) {
							return { read: false, findings: 0, auditEvents: 0 } satisfies FeedPoll
						}
						const cursorAt = Option.getOrNull(
							Option.flatMap(stateOf(region, source), (state) =>
								Option.fromNullOr(state.cursorAt),
							),
						)
						const target = {
							httpClient,
							session,
							accountId: row.accountId,
							region,
							cursorAt,
							windowMs: Option.getOrNull(
								Option.flatMap(stateOf(region, source), (state) =>
									Option.fromNullOr(state.windowMs),
								),
							),
							nowMs: now,
							deadlineMs,
						}
						const recordState = (read: {
							readonly state: CloudServiceState
							readonly cursorAt: number | null
							readonly windowMs: number | null
							readonly lastError: string | null
						}) =>
							Effect.flatMap(Clock.currentTimeMillis, (checkedAt) =>
								store.recordServiceState({
									orgId: row.orgId,
									provider: "aws",
									connectionId: row.id,
									region,
									source,
									state: read.state,
									cursorAt: read.cursorAt,
									windowMs: read.windowMs,
									lastError: read.lastError,
									checkedAt,
								}),
							)
						if (source === "cloudtrail") {
							const trail = yield* readCloudTrail(target, (events) =>
								auditTrail.write(row.orgId, events),
							)
							yield* recordState(trail)
							return { read: true, findings: 0, auditEvents: trail.events } satisfies FeedPoll
						}
						const feed = {
							orgId: row.orgId,
							provider: "aws" as const,
							connectionId: row.id,
							region,
							source,
						}
						const write = (findings: ReadonlyArray<FindingRead>) =>
							Effect.flatMap(Clock.currentTimeMillis, (syncedAt) =>
								store
									.upsertFindings(
										Arr.map(findings, (finding) => ({
											...finding,
											orgId: row.orgId,
											provider: "aws" as const,
											connectionId: row.id,
											accountId: row.accountId,
											region,
											source,
										})),
										syncedAt,
									)
									.pipe(Effect.asVoid),
							)
						const read = yield* readSource(source, target, write)
						if (read.state === "enabled" && read.seenIds !== null) {
							yield* store.resolve(feed, { except: read.seenIds }, now)
						}
						// Inspector too: a second it skipped may hold updates no later read sees.
						const beforeDeadline = (yield* Clock.currentTimeMillis) < deadlineMs
						if (read.state === "enabled" && source !== "access_analyzer" && beforeDeadline) {
							const stale = yield* store.staleIds(
								feed,
								Num.subtract(now, RECONCILE_AFTER_MS),
								RECONCILE_BATCH,
							)
							if (stale.length > 0) {
								const refreshed = yield* refreshFindings(source, target, stale)
								yield* write(refreshed.found)
								yield* store.resolve(feed, { only: refreshed.missing }, now)
							}
						}
						yield* recordState(read)
						return { read: true, findings: read.findings, auditEvents: 0 } satisfies FeedPoll
					}),
				{ concurrency: READ_CONCURRENCY },
			)
			yield* store.pruneClosed(row.orgId, Num.subtract(now, CLOSED_FINDING_RETENTION_MS))
			// Rows stored before the compliance columns existed; a no-op once they are filled.
			yield* store.backfillCompliance(row.orgId)
			const reads = Arr.filter(polls, (poll) => poll.read).length
			const findings = Arr.reduce(polls, 0, (total, poll) => Num.sum(total, poll.findings))
			const auditEvents = Arr.reduce(polls, 0, (total, poll) => Num.sum(total, poll.auditEvents))
			yield* Effect.annotateCurrentSpan({
				"maple.aws.regions": regions.length,
				"maple.cloud_security.reads": reads,
				"maple.cloud_security.deferred": Num.subtract(due.length, reads),
				"maple.cloud_security.findings": findings,
				"maple.cloud_security.audit_events": auditEvents,
			})
			return { reads, findings, auditEvents, failed: false } satisfies ConnectionPoll
		})

		const pollAll = Effect.gen(function* () {
			if (signer === undefined)
				return { connections: 0, failedConnections: 0, reads: 0, findings: 0, auditEvents: 0 }
			// Every org's connections: the module filter is jsonb, so it is applied here.
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(AwsConnections)
						.select()
						.where(($) => [$.grantedModules.isNotNull()]),
				),
			)
			const isOn = (row: AwsConnectionRow, module: AwsModule) =>
				Arr.contains(row.modules, module) && awsModuleGranted(row.grantedModules, module)
			// CloudTrail feeds the audit log; every other feed is a findings source of the security module.
			const withFeeds = Arr.map(rows, (row) => ({
				row,
				feeds: Arr.filter(AwsSecurityFeed.literals, (feed) =>
					feed === "cloudtrail" ? isOn(row, "audit") : isOn(row, "security"),
				),
			}))
			const eligible = Arr.filter(withFeeds, (entry) => entry.feeds.length > 0)
			const currentTimeMs = yield* Clock.currentTimeMillis
			const deadlineMs = Num.sum(currentTimeMs, TICK_BUDGET_MS)
			// A random order each tick: when the budget runs out, no connection is always the one left out.
			const order = yield* Random.shuffle(eligible)
			const polls = yield* pollFleet(
				order,
				({ row, feeds }) => pollConnection(signer, row, feeds, deadlineMs),
				{
					message: "AWS security findings poll failed",
					annotations: ({ row }) => ({ orgId: row.orgId, connectionId: row.id }),
					fallback: (): ConnectionPoll => ({ reads: 0, findings: 0, auditEvents: 0, failed: true }),
				},
				CONNECTION_CONCURRENCY,
			)
			const summary = {
				connections: eligible.length,
				failedConnections: Arr.filter(polls, (poll) => poll.failed).length,
				reads: Arr.reduce(polls, 0, (total, poll) => Num.sum(total, poll.reads)),
				findings: Arr.reduce(polls, 0, (total, poll) => Num.sum(total, poll.findings)),
				auditEvents: Arr.reduce(polls, 0, (total, poll) => Num.sum(total, poll.auditEvents)),
			} satisfies AwsSecurityPollSummary
			yield* Effect.annotateCurrentSpan({
				"maple.cloud_security.connections": summary.connections,
				"maple.cloud_security.failed_connections": summary.failedConnections,
				"maple.cloud_security.findings": summary.findings,
			})
			return summary
		}).pipe(Effect.withSpan("AwsSecurityFindingsService.pollAll"))

		const pollConnectionById = Effect.fn("AwsSecurityFindingsService.pollConnectionById")(function* (
			connectionId: AwsConnectionRow["id"],
		) {
			if (signer === undefined) return { active: false }
			const [row] = yield* dbExecute((db) =>
				db.run(
					PG.from(AwsConnections)
						.select()
						.where(($) => [$.id.eq(connectionId), $.grantedModules.isNotNull()])
						.limit(1),
				),
			)
			if (row === undefined) return { active: false }
			const isOn = (module: AwsModule) =>
				Arr.contains(row.modules, module) && awsModuleGranted(row.grantedModules, module)
			const feeds = Arr.filter(AwsSecurityFeed.literals, (feed) =>
				feed === "cloudtrail" ? isOn("audit") : isOn("security"),
			)
			if (feeds.length === 0) return { active: false }
			const currentTimeMs = yield* Clock.currentTimeMillis
			yield* pollConnection(signer, row, feeds, Num.sum(currentTimeMs, TICK_BUDGET_MS)).pipe(
				Effect.catchTags({
					"@maple/backend/cloud-security/AssumeFailed": (error) =>
						Effect.logWarning("AWS security connection assume failed").pipe(
							Effect.annotateLogs({
								orgId: row.orgId,
								connectionId: row.id,
								error: error.message,
							}),
						),
					"@maple/http/errors/AuditTrailPersistenceError": (error) =>
						Effect.logWarning("AWS security audit trail persistence failed").pipe(
							Effect.annotateLogs({
								orgId: row.orgId,
								connectionId: row.id,
								error: error.message,
							}),
						),
				}),
			)
			return { active: true }
		})

		return { pollAll, pollConnectionById } satisfies AwsSecurityFindingsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([CloudSecurityStore.layer, AuditTrailService.layer, FetchHttpClient.layer]),
	)
}
