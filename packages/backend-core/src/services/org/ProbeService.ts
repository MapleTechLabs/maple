import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import { Array as Arr, Clock, Context, Effect, Layer, Number as Num } from "effect"
import type { MapleDb } from "@maple/db/client"
import { ProbeRevisions, ProbeReports } from "@maple/db/tables"
import type { OrgId, UserId } from "@maple/primitives"
import {
	ProbeConflictError,
	ProbePersistenceError,
	type ProbeConfiguration,
	type ProbeReport,
	type CreateProbe,
	type InvestigationProbe,
	type ProbeScope,
	type ProbeSnapshot,
	type StopProbe,
} from "@maple/domain/http/probes"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend-platform/db-execute"

// A failed connection may leave COMMIT in flight. A reconciliation read must
// wait for the writer before treating a missing approval as a refusal.
const lockPublication = (db: MapleDb, orgId: OrgId) =>
	db.execute(Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext('probe_revisions'))`)

// A retry after the database committed but before chat recorded the outcome
// must recover the same activation, even after it has expired.
const approved = (db: MapleDb, orgId: OrgId, scope: ProbeScope, approvalId: string) =>
	db
		.run(
			PG.from(ProbeRevisions)
				.select(($) => ({ snapshot: $.snapshot }))
				.where(($) => [
					$.orgId.eq(orgId),
					$.service.eq(scope.service),
					$.environment.eq(scope.environment),
					PG.jsonText($.snapshot, "approval_id").eq(approvalId),
				])
				.limit(1),
		)
		.pipe(
			Effect.map((rows) => {
				const snapshot = rows[0]?.snapshot
				if (!snapshot || snapshot.target === null) return
				const { approval_id: _approval, ...activation } = snapshot
				return configuration(scope, activation)
			}),
		)

const latest = (db: MapleDb, orgId: OrgId, scope: ProbeScope) =>
	db
		.run(
			PG.from(ProbeRevisions)
				.select(($) => ({ snapshot: $.snapshot }))
				.where(($) => [
					$.orgId.eq(orgId),
					$.service.eq(scope.service),
					$.environment.eq(scope.environment),
				])
				.orderBy(($) => [[$.revision, "desc"]])
				.limit(1),
		)
		.pipe(
			Effect.map((rows) => {
				const snapshot = rows[0]?.snapshot
				if (!snapshot || snapshot.target === null) return snapshot
				const { approval_id: _approval, ...activation } = snapshot
				return activation
			}),
		)

// The revision following each activation belongs to its stop, explicit or automatic.
// Repeated reads after expiry produce the same tombstone without a scheduled job.
function effective(last: ProbeSnapshot | undefined, now: number): ProbeSnapshot {
	if (last === undefined) return { revision: 0, target: null }
	if (last.target !== null && last.expires_at_ms <= now)
		return { revision: Num.increment(last.revision), target: null }
	return last
}

const configuration = (
	{ service, environment }: ProbeScope,
	snapshot: ProbeSnapshot,
): ProbeConfiguration => ({ service, environment, snapshot })

const REPORT_FRESH_MS = 180_000
const MAX_PROCESSES = 100
const MAX_SELECTIONS = 200

type Report = Pick<ProbeReport, "revision" | "targets">

function inventory(scope: ProbeScope, rows: ReadonlyArray<Report>, truncated: boolean) {
	const entries = new Map<
		string,
		{
			target: string
			parameter: string
			span_name?: string
			configured_instances: number
			bound_instances: number
		}
	>()
	for (const row of rows) {
		const seen = new Set<string>()
		for (const target of row.targets) {
			for (const parameter of target.parameters) {
				const key = `${target.target}#${parameter}`
				if (seen.has(key)) continue
				seen.add(key)
				if (!entries.has(key) && entries.size >= MAX_SELECTIONS) {
					truncated = true
					continue
				}
				const entry = entries.get(key) ?? {
					target: target.target,
					parameter,
					...(target.span_name ? { span_name: target.span_name } : undefined),
					configured_instances: 0,
					bound_instances: 0,
				}
				// Conflicting or legacy manifests cannot establish an AI span binding.
				if (entry.span_name !== target.span_name) delete entry.span_name
				entry.configured_instances = Num.increment(entry.configured_instances)
				if (target.bound) entry.bound_instances = Num.increment(entry.bound_instances)
				entries.set(key, entry)
			}
		}
	}
	return {
		service: scope.service,
		environment: scope.environment,
		instances: rows.length,
		truncated,
		targets: [...entries.values()],
	}
}

export class ProbeService extends Context.Service<ProbeService>()("@maple/backend/services/ProbeService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const execute = makeDbExecute(
			database,
			"ProbeService",
			makePersistenceErrorMapper(ProbePersistenceError, "Probe configuration unavailable"),
		)

		const get = Effect.fn("ProbeService.get")(function* (orgId: OrgId, scope: ProbeScope) {
			const last = yield* execute((db) => latest(db, orgId, scope))
			const now = yield* Clock.currentTimeMillis
			const snapshot = effective(last, now)
			if (snapshot.target === null) return configuration(scope, snapshot)
			// Request roots are telemetry and only needed by the investigation controller.
			const { root_operation: _root, ...client } = snapshot
			return configuration(scope, client)
		})

		const findApproval = (orgId: OrgId, scope: ProbeScope, approvalId: string) =>
			execute((db) => approved(db, orgId, scope, approvalId))

		const reconcileApproval = Effect.fn("ProbeService.reconcileApproval")(function* (
			orgId: OrgId,
			scope: ProbeScope,
			approvalId: string,
		) {
			return yield* execute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* lockPublication(db, orgId)
						return yield* approved(db, orgId, scope, approvalId)
					}),
				),
			)
		})

		const publish = Effect.fn("ProbeService.publish")(function* (
			orgId: OrgId,
			userId: UserId,
			input: CreateProbe | StopProbe | (CreateProbe & InvestigationProbe),
			approvalId?: string,
		) {
			const result = yield* execute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* lockPublication(db, orgId)
						if (approvalId) {
							const existing = yield* approved(db, orgId, input, approvalId)
							if (existing) return { config: existing, inserted: false }
						}
						const last = yield* latest(db, orgId, input)
						const now = yield* Clock.currentTimeMillis
						const current = effective(last, now)
						const revision = Num.increment(current.revision)
						let snapshot: ProbeSnapshot
						if ("revision" in input) {
							if (current.target === null || input.revision !== current.revision)
								return "That revision is no longer active. Call get_probe to check the current configuration."
							snapshot = { revision, target: null }
						} else {
							if (current.target !== null)
								return "A probe is already active. Call get_probe and wait for expiry or stop that revision."
							snapshot = {
								revision,
								target: input.target,
								...("span_name" in input
									? { span_name: input.span_name, root_operation: input.root_operation }
									: undefined),
								parameter: input.parameter,
								max_events: input.max_events,
								expires_at_ms: Num.sum(now, Num.multiply(input.duration_seconds, 1000)),
							}
						}
						yield* db.run(
							PG.insertInto(ProbeRevisions).values({
								orgId,
								userId,
								service: input.service,
								environment: input.environment,
								revision,
								snapshot:
									approvalId && snapshot.target !== null
										? { ...snapshot, approval_id: approvalId }
										: snapshot,
								createdAt: now,
							}),
						)
						return { config: configuration(input, snapshot), inserted: true }
					}),
				),
			)
			if (typeof result === "string") return yield* new ProbeConflictError({ message: result })
			// A slow commit can consume the whole requested lifetime. Preserve the audit
			// record and its expiry, but never announce a newly expired capture as active.
			const { snapshot } = result.config
			if (
				result.inserted &&
				snapshot.target !== null &&
				snapshot.expires_at_ms <= (yield* Clock.currentTimeMillis)
			)
				return yield* new ProbeConflictError({
					message:
						"The activation expired during publication. Check the revision with get_probe before requesting another capture.",
				})
			return result.config
		})
		const report = Effect.fn("ProbeService.report")(function* (orgId: OrgId, input: ProbeReport) {
			const reportedAt = yield* Clock.currentTimeMillis
			const { service, environment, instance, revision, targets } = input
			yield* execute((db) =>
				Effect.gen(function* () {
					yield* db.run(
						PG.insertInto(ProbeReports)
							.values({ orgId, service, environment, instance, revision, targets, reportedAt })
							.onConflictDoUpdate({
								target: ["orgId", "service", "environment", "instance"],
								set: { revision, targets, reportedAt },
								where: ($) => $.revision.lte(revision),
							}),
					)
					yield* db.run(
						PG.deleteFrom(ProbeReports).where(($) => [
							$.orgId.eq(orgId),
							$.reportedAt.lt(Num.subtract(reportedAt, REPORT_FRESH_MS)),
						]),
					)
				}),
			)
			return { received_at_ms: reportedAt }
		})

		const recent = Effect.fnUntraced(function* (orgId: OrgId, scope: ProbeScope, revision?: number) {
			const now = yield* Clock.currentTimeMillis
			const rows = yield* execute((db) =>
				db.run(
					PG.from(ProbeReports)
						.select(($) => ({ revision: $.revision, targets: $.targets }))
						.where(($) => [
							$.orgId.eq(orgId),
							$.service.eq(scope.service),
							$.environment.eq(scope.environment),
							$.reportedAt.gt(Num.subtract(now, REPORT_FRESH_MS)),
							...(revision === undefined ? [] : [$.revision.eq(revision)]),
						])
						.orderBy(($) => [
							[$.reportedAt, "desc"],
							[$.instance, "asc"],
						])
						.limit(Num.increment(MAX_PROCESSES)),
				),
			)
			return { rows: Arr.take(rows, MAX_PROCESSES), truncated: rows.length > MAX_PROCESSES }
		})

		const listTargets = Effect.fn("ProbeService.listTargets")(function* (
			orgId: OrgId,
			scope: ProbeScope,
		) {
			const { rows, truncated } = yield* recent(orgId, scope)
			return inventory(scope, rows, truncated)
		})

		// Resolve historical activations too. Telemetry can arrive after a stop or expiry.
		const verification = Effect.fn("ProbeService.verification")(function* (
			orgId: OrgId,
			scope: StopProbe,
		) {
			// Read acknowledgements first so a reported stop cannot precede our view of the stop.
			const { rows: acknowledged, truncated } = yield* recent(orgId, scope, scope.revision)
			const [activation, next] = yield* execute((db) =>
				db.run(
					PG.from(ProbeRevisions)
						.select(($) => ({ snapshot: $.snapshot, createdAt: $.createdAt }))
						.where(($) => [
							$.orgId.eq(orgId),
							$.service.eq(scope.service),
							$.environment.eq(scope.environment),
							$.revision.gte(scope.revision),
						])
						.orderBy(($) => [[$.revision, "asc"]])
						.limit(2),
				),
			)
			if (
				!activation ||
				activation.snapshot.revision !== scope.revision ||
				activation.snapshot.target === null
			)
				return yield* new ProbeConflictError({
					message: "No activation with that revision in this service and environment.",
				})
			const { target, parameter, expires_at_ms, span_name, root_operation } = activation.snapshot
			// A stop takes effect on each SDK's next poll. The writer's pre-commit timestamp
			// cannot bound capture. The SDK enforces expiry even if it misses the stop.
			const now = yield* Clock.currentTimeMillis
			const bound = Arr.filter(acknowledged, (row) =>
				Arr.some(
					row.targets,
					(item) =>
						item.bound &&
						item.target === target &&
						(!span_name || item.span_name === span_name) &&
						Arr.contains(item.parameters, parameter),
				),
			)
			return {
				target,
				parameter,
				...(span_name && root_operation ? { span_name, root_operation } : undefined),
				start: activation.createdAt,
				end: Num.ReducerMin.combine(expires_at_ms, Num.increment(now)),
				active: !next && now < expires_at_ms,
				reporting_instances: acknowledged.length,
				bound_instances: bound.length,
				truncated,
			}
		})

		return { get, findApproval, reconcileApproval, publish, report, listTargets, verification }
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
