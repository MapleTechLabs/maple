import { randomUUID } from "node:crypto"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertRules, Slos } from "@maple/db/tables"
import {
	SloNotFoundError,
	SloPersistenceError,
	SloValidationError,
	AlertThresholds,
	type WarehouseReadError,
	type TenantContext,
} from "@maple/domain/http"
import {
	type AlertDestinationId,
	AlertRuleId,
	type OrgId,
	SloId,
	SloWindowDays,
	type UserId,
} from "@maple/primitives"
import {
	budgetRemaining,
	sliRatio,
	SloTargetPercent,
	type SloBurnWindow,
	type SloHistoryPoint,
	SloSli,
} from "@maple/domain/slo"
import {
	Number as Num,
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Option,
	Schema,
	String as Str,
} from "effect"
import type { MapleDb } from "@maple/db/client"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { makeSloPersistenceError } from "./slo-persistence"
import { deleteRuleRows } from "@maple/backend-alerting/AlertRulesService"
import { makeManagedRuleWriter } from "@maple/backend-alerting/managed-rule-write"
import { lockOrgAlertRules } from "@maple/backend-notifications/alert-persistence"
import { SloReadService } from "./SloReadService"
import { sloRuleFields, type SloRuleInput } from "./slo-alert-rule"

export interface SloRecord {
	readonly id: SloId
	readonly orgId: OrgId
	readonly name: string
	readonly description: string | null
	readonly serviceName: string
	readonly environments: ReadonlyArray<string>
	readonly sli: SloSli
	readonly targetPercent: number
	readonly windowDays: SloWindowDays
	readonly alertRuleId: AlertRuleId | null
	readonly alerting: SloAlerting
	readonly createdAt: number
	readonly updatedAt: number
}

/** The SLO's burn-rate alert: on or off, and who each tier notifies. */
export interface SloAlerting {
	readonly enabled: boolean
	/** Notified when the fast burn (critical, page) fires. */
	readonly criticalDestinationIds: ReadonlyArray<AlertDestinationId>
	/** Notified when the slow burn (warning, ticket) fires; a critical incident notifies them too. */
	readonly warningDestinationIds: ReadonlyArray<AlertDestinationId>
}

export interface CreateSloInput {
	readonly name: string
	readonly description?: string | null
	readonly serviceName: string
	readonly environments?: ReadonlyArray<string>
	readonly sli: SloSli
	readonly targetPercent: number
	readonly windowDays?: SloWindowDays
	readonly alerting?: Partial<SloAlerting>
	readonly createdBy: UserId
}

export interface UpdateSloInput {
	readonly name?: string
	readonly description?: string | null
	readonly serviceName?: string
	readonly environments?: ReadonlyArray<string>
	readonly sli?: SloSli
	readonly targetPercent?: number
	readonly windowDays?: SloWindowDays
	readonly alerting?: Partial<SloAlerting>
	readonly updatedBy: UserId
}

type SloError = SloNotFoundError | SloValidationError | SloPersistenceError

export interface SloStatus {
	/** The read's end, snapped to the minute. */
	readonly asOfMs: number
	readonly total: number
	readonly good: number
	/** Spans recorded over the SLO window, before sampling weights. */
	readonly samples: number
	/** Good share over the SLO window, `null` without events. */
	readonly sli: number | null
	/** Share of the window's budget left: 1 untouched, negative when overspent. */
	readonly budgetRemaining: number
	readonly burnWindows: ReadonlyArray<SloBurnWindow>
}

export interface SloHistory {
	readonly asOfMs: number
	readonly bucketSeconds: number
	readonly points: ReadonlyArray<SloHistoryPoint>
}

type SloReadError = SloNotFoundError | SloPersistenceError | WarehouseReadError

export interface SlosServiceApi {
	readonly list: (orgId: OrgId) => Effect.Effect<ReadonlyArray<SloRecord>, SloPersistenceError>
	readonly get: (
		orgId: OrgId,
		sloId: SloId,
	) => Effect.Effect<SloRecord, SloNotFoundError | SloPersistenceError>
	readonly create: (
		orgId: OrgId,
		input: CreateSloInput,
	) => Effect.Effect<SloRecord, SloValidationError | SloPersistenceError>
	readonly update: (orgId: OrgId, sloId: SloId, input: UpdateSloInput) => Effect.Effect<SloRecord, SloError>
	readonly delete: (
		orgId: OrgId,
		sloId: SloId,
	) => Effect.Effect<SloId, SloNotFoundError | SloPersistenceError>
	/** Where the SLO stands now: its SLI, budget left and each burn window. */
	readonly status: (tenant: TenantContext, sloId: SloId) => Effect.Effect<SloStatus, SloReadError>
	/** The good share from `startMs` to `endMs`, `null` without events. */
	readonly attainment: (
		tenant: TenantContext,
		sloId: SloId,
		period: { readonly startMs: number; readonly endMs: number },
	) => Effect.Effect<number | null, SloReadError>
	/** Every SLO's status at once, for the SLOs list: a handful of reads, not two per SLO. */
	readonly statuses: (
		tenant: TenantContext,
	) => Effect.Effect<
		ReadonlyArray<{ readonly slo: SloRecord; readonly status: SloStatus }>,
		SloPersistenceError | WarehouseReadError
	>
	/** The budget chart: hourly points over the SLO window. */
	readonly history: (tenant: TenantContext, sloId: SloId) => Effect.Effect<SloHistory, SloReadError>
}

export const DEFAULT_SLO_WINDOW_DAYS: SloWindowDays = 30

/** Each SLO's rule reads the warehouse every minute; the cap bounds that per org. */
export const MAX_SLOS_PER_ORG = 50

const invalid = (message: string) => new SloValidationError({ message })
const writeRule = makeManagedRuleWriter(
	invalid,
	(name) => `An alert rule named '${name}' already exists; rename it or pick another SLO name`,
)

const notFound = (sloId: SloId) => new SloNotFoundError({ sloId, message: "SLO not found" })

const requireText = (field: string, value: string) => {
	const trimmed = Str.trim(value)
	return trimmed.length === 0 ? Effect.fail(invalid(`${field} is required`)) : Effect.succeed(trimmed)
}

const validateTarget = (value: number) =>
	Schema.decodeEffect(SloTargetPercent)(value).pipe(
		Effect.mapError(() => invalid("target_percent must be between 50 and 99.999")),
	)

const validateWindow = (value: number) =>
	Schema.decodeUnknownEffect(SloWindowDays)(value).pipe(
		Effect.mapError(() => invalid("window_days must be 7, 28 or 30")),
	)

const normalizeEnvironments = (environments: ReadonlyArray<string>) =>
	Arr.dedupe(Arr.filter(Arr.map(environments, Str.trim), Str.isNonEmpty))

/** Every SLO with its burn-rate rule, which carries the alerting settings. */
const selectSlos = () =>
	PG.from(Slos, "s")
		.leftJoin(AlertRules, "r", (slo, rule) => slo.alertRuleId.eq(rule.id).and(slo.orgId.eq(rule.orgId)))
		.select(($) => ({
			id: $.id,
			orgId: $.orgId,
			name: $.name,
			description: $.description,
			serviceName: $.serviceName,
			environmentsJson: $.environmentsJson,
			sliJson: $.sliJson,
			targetPercent: $.targetPercent,
			windowDays: $.windowDays,
			alertRuleId: $.alertRuleId,
			ruleEnabled: $.r.enabled,
			ruleThresholdsJson: $.r.thresholdsJson,
			createdAt: $.createdAt,
			updatedAt: $.updatedAt,
		}))

interface SloSelectRow {
	readonly id: SloId
	readonly orgId: OrgId
	readonly name: string
	readonly description: string | null
	readonly serviceName: string
	readonly environmentsJson: ReadonlyArray<string>
	readonly sliJson: SloSli
	readonly targetPercent: number
	readonly windowDays: SloWindowDays
	readonly alertRuleId: AlertRuleId | null
	readonly ruleEnabled: boolean | null
	/** Untyped jsonb: read through `decodeThresholds`. */
	readonly ruleThresholdsJson: unknown
	readonly createdAt: number
	readonly updatedAt: number
}

const decodeThresholds = Schema.decodeUnknownOption(AlertThresholds)

/** A tier's destinations; none when the rule is missing (an SLO saved before burn alerts). */
const tierDestinations = (row: SloSelectRow, severity: "critical" | "warning") =>
	decodeThresholds(row.ruleThresholdsJson).pipe(
		Option.flatMap((tiers) => Arr.findFirst(tiers, (tier) => tier.severity === severity)),
		Option.match({
			onNone: (): ReadonlyArray<AlertDestinationId> => [],
			onSome: (tier) => tier.destinationIds,
		}),
	)

const toRecord = (row: SloSelectRow): SloRecord => ({
	id: row.id,
	orgId: row.orgId,
	name: row.name,
	description: row.description,
	serviceName: row.serviceName,
	environments: row.environmentsJson,
	sli: row.sliJson,
	targetPercent: row.targetPercent,
	windowDays: row.windowDays,
	alertRuleId: row.alertRuleId,
	alerting: {
		enabled: row.ruleEnabled ?? false,
		criticalDestinationIds: tierDestinations(row, "critical"),
		warningDestinationIds: tierDestinations(row, "warning"),
	},
	createdAt: row.createdAt,
	updatedAt: row.updatedAt,
})

const sameSli = Schema.toEquivalence(SloSli)

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
	a.length === b.length && Arr.every(a, (id, index) => id === b[index])

/** Names are unique per org: the list, incidents and notifications identify an SLO by it. */
const ensureNameFree = Effect.fnUntraced(function* (db: MapleDb, orgId: OrgId, name: string, sloId: SloId) {
	const same = yield* db.run(
		PG.from(Slos)
			.select("id")
			.where(($) => [$.orgId.eq(orgId), $.name.eq(name), $.id.neq(sloId)])
			.limit(1),
	)
	if (same.length > 0) return yield* invalid(`An SLO named '${name}' already exists; pick another name`)
})

export class SlosService extends Context.Service<SlosService, SlosServiceApi>()(
	"@maple/backend/services/slos/SlosService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const dbExecute = makeDbExecute(database, "SlosService", makeSloPersistenceError)
			const reads = yield* SloReadService
			const nowMinute = Effect.map(Clock.currentTimeMillis, (now) =>
				Num.multiply(Math.floor(Num.divideUnsafe(now, 60_000)), 60_000),
			)

			const selectOne = (orgId: OrgId, sloId: SloId) =>
				dbExecute((db) =>
					db.run(
						selectSlos()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(sloId)])
							.limit(1),
					),
				).pipe(
					Effect.flatMap((rows) => {
						const row = rows[0]
						return row === undefined
							? Effect.fail(notFound(sloId))
							: Effect.succeed(toRecord(row))
					}),
				)

			const list = Effect.fn("SlosService.list")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const rows = yield* dbExecute((db) =>
					db.run(
						selectSlos()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["createdAt", "desc"], ["id", "desc"]),
					),
				)
				return Arr.map(rows, toRecord)
			})

			const get = Effect.fn("SlosService.get")(function* (orgId: OrgId, sloId: SloId) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.slo.id": sloId })
				return yield* selectOne(orgId, sloId)
			})

			const create = Effect.fn("SlosService.create")(function* (orgId: OrgId, input: CreateSloInput) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.slo.sli": input.sli._tag })
				const name = yield* requireText("name", input.name)
				const serviceName = yield* requireText("service_name", input.serviceName)
				const targetPercent = yield* validateTarget(input.targetPercent)
				const windowDays = yield* validateWindow(input.windowDays ?? DEFAULT_SLO_WINDOW_DAYS)
				const environments = normalizeEnvironments(input.environments ?? [])
				const now = yield* Clock.currentTimeMillis
				const id = SloId.make(randomUUID())
				const ruleId = AlertRuleId.make(randomUUID())
				const rule: SloRuleInput = {
					name,
					serviceName,
					environments,
					targetPercent,
					enabled: input.alerting?.enabled ?? true,
					criticalDestinationIds: Arr.dedupe(input.alerting?.criticalDestinationIds ?? []),
					warningDestinationIds: Arr.dedupe(input.alerting?.warningDestinationIds ?? []),
				}
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockOrgAlertRules(db, orgId)
							const [existing] = yield* db.run(
								PG.from(Slos)
									.select(() => ({ count: PG.count() }))
									.where(($) => [$.orgId.eq(orgId)]),
							)
							if (Number(existing?.count ?? 0) >= MAX_SLOS_PER_ORG) {
								return yield* invalid(
									`An organization can have at most ${MAX_SLOS_PER_ORG} SLOs`,
								)
							}
							yield* ensureNameFree(db, orgId, name, id)
							yield* writeRule(db, {
								orgId,
								id: ruleId,
								fields: sloRuleFields(rule),
								actor: input.createdBy,
								now,
								operation: "insert",
							})
							yield* db.run(
								PG.insertInto(Slos).values({
									id,
									orgId,
									name,
									description: input.description ?? null,
									serviceName,
									environmentsJson: environments,
									sliJson: input.sli,
									targetPercent,
									windowDays,
									alertRuleId: ruleId,
									createdBy: input.createdBy,
									updatedBy: input.createdBy,
									createdAt: now,
									updatedAt: now,
								}),
							)
						}),
					),
				)
				return yield* selectOne(orgId, id).pipe(
					Effect.catchTag("@maple/http/errors/SloNotFoundError", () =>
						Effect.fail(new SloPersistenceError({ message: "Created SLO not found" })),
					),
				)
			})

			const update = Effect.fn("SlosService.update")(function* (
				orgId: OrgId,
				sloId: SloId,
				input: UpdateSloInput,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.slo.id": sloId })
				const name = input.name === undefined ? undefined : yield* requireText("name", input.name)
				const serviceName =
					input.serviceName === undefined
						? undefined
						: yield* requireText("service_name", input.serviceName)
				const targetPercent =
					input.targetPercent === undefined ? undefined : yield* validateTarget(input.targetPercent)
				const windowDays =
					input.windowDays === undefined ? undefined : yield* validateWindow(input.windowDays)
				const environments = Option.getOrUndefined(
					Option.map(Option.fromUndefinedOr(input.environments), normalizeEnvironments),
				)
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// Lock, then re-read: the rule is rebuilt from a row no other write changes
							// before commit, and a concurrent delete either finished first or waits.
							yield* lockOrgAlertRules(db, orgId)
							const lockedRows = yield* db.run(
								selectSlos()
									.where(($) => [$.orgId.eq(orgId), $.id.eq(sloId)])
									.limit(1),
							)
							const lockedRow = lockedRows[0]
							if (lockedRow === undefined) return yield* notFound(sloId)
							const locked = toRecord(lockedRow)
							// No rule yet (saved before burn alerts), or its row is gone: write one.
							const ruleMissing = locked.alertRuleId === null || lockedRow.ruleEnabled === null
							if (name !== undefined) yield* ensureNameFree(db, orgId, name, sloId)
							const rule: SloRuleInput = {
								name: name ?? locked.name,
								serviceName: serviceName ?? locked.serviceName,
								environments: environments ?? locked.environments,
								targetPercent: targetPercent ?? locked.targetPercent,
								// A missing rule comes back switched on.
								enabled: input.alerting?.enabled ?? (ruleMissing || locked.alerting.enabled),
								criticalDestinationIds:
									input.alerting?.criticalDestinationIds === undefined
										? locked.alerting.criticalDestinationIds
										: Arr.dedupe(input.alerting.criticalDestinationIds),
								warningDestinationIds:
									input.alerting?.warningDestinationIds === undefined
										? locked.alerting.warningDestinationIds
										: Arr.dedupe(input.alerting.warningDestinationIds),
							}
							// The rule is written only when it changes: alert_rules is synced to browsers.
							const ruleChanged =
								ruleMissing ||
								// Neither input is displayed on the rule, but both affect an in-flight check.
								(input.sli !== undefined && !sameSli(input.sli, locked.sli)) ||
								(windowDays !== undefined && windowDays !== locked.windowDays) ||
								rule.name !== locked.name ||
								rule.serviceName !== locked.serviceName ||
								// The target sets the burn each tier is stored and shown at.
								rule.targetPercent !== locked.targetPercent ||
								!sameIds(rule.environments, locked.environments) ||
								rule.enabled !== locked.alerting.enabled ||
								!sameIds(
									rule.criticalDestinationIds,
									locked.alerting.criticalDestinationIds,
								) ||
								!sameIds(rule.warningDestinationIds, locked.alerting.warningDestinationIds)
							const ruleId = locked.alertRuleId ?? AlertRuleId.make(randomUUID())
							if (ruleChanged) {
								yield* writeRule(db, {
									orgId,
									id: ruleId,
									fields: sloRuleFields(rule),
									actor: input.updatedBy,
									now,
									operation: ruleMissing ? "insert" : "update",
								})
							}
							yield* db.run(
								PG.update(Slos)
									.set({
										...(locked.alertRuleId === null
											? { alertRuleId: ruleId }
											: undefined),
										...Option.match(Option.fromUndefinedOr(name), {
											onNone: () => undefined,
											onSome: (name) => ({ name }),
										}),
										...Option.match(Option.fromUndefinedOr(input.description), {
											onNone: () => undefined,
											onSome: (description) => ({ description }),
										}),
										...Option.match(Option.fromUndefinedOr(serviceName), {
											onNone: () => undefined,
											onSome: (serviceName) => ({ serviceName }),
										}),
										...Option.match(Option.fromUndefinedOr(environments), {
											onNone: () => undefined,
											onSome: (environments) => ({ environmentsJson: environments }),
										}),
										...Option.match(Option.fromUndefinedOr(input.sli), {
											onNone: () => undefined,
											onSome: (sli) => ({ sliJson: sli }),
										}),
										...Option.match(Option.fromUndefinedOr(targetPercent), {
											onNone: () => undefined,
											onSome: (targetPercent) => ({ targetPercent }),
										}),
										...Option.match(Option.fromUndefinedOr(windowDays), {
											onNone: () => undefined,
											onSome: (windowDays) => ({ windowDays }),
										}),
										updatedBy: input.updatedBy,
										updatedAt: now,
									})
									.where(($) => [$.orgId.eq(orgId), $.id.eq(sloId)]),
							)
						}),
					),
				)
				return yield* selectOne(orgId, sloId)
			})

			const remove = Effect.fn("SlosService.delete")(function* (orgId: OrgId, sloId: SloId) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.slo.id": sloId })
				// The burn-rate rule goes with the SLO, through the rule delete's own cascade.
				const removed = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							yield* lockOrgAlertRules(db, orgId)
							const rows = yield* db.run(
								PG.deleteFrom(Slos)
									.where(($) => [$.orgId.eq(orgId), $.id.eq(sloId)])
									.returning("id", "alertRuleId"),
							)
							const ruleId = rows[0]?.alertRuleId ?? null
							if (ruleId !== null) yield* deleteRuleRows(db, orgId, ruleId)
							return rows
						}),
					),
				)
				if (removed.length === 0) return yield* notFound(sloId)
				return sloId
			})

			const status = Effect.fn("SlosService.status")(function* (tenant: TenantContext, sloId: SloId) {
				yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.slo.id": sloId })
				const slo = yield* selectOne(tenant.orgId, sloId)
				const asOfMs = yield* nowMinute
				const [totals, windows] = yield* Effect.all(
					[reads.windowTotals(tenant, slo, asOfMs), reads.burnWindows(tenant, slo, asOfMs)],
					{ concurrency: 2 },
				)
				return {
					asOfMs,
					total: totals.total,
					good: totals.good,
					samples: totals.samples ?? totals.total,
					sli: sliRatio(totals),
					budgetRemaining: budgetRemaining(totals, slo.targetPercent),
					burnWindows: windows,
				} satisfies SloStatus
			})

			const attainment = Effect.fn("SlosService.attainment")(function* (
				tenant: TenantContext,
				sloId: SloId,
				period: { readonly startMs: number; readonly endMs: number },
			) {
				yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.slo.id": sloId })
				const slo = yield* selectOne(tenant.orgId, sloId)
				const totals = yield* reads.periodTotals(tenant, slo, period)
				return sliRatio(totals)
			})

			const statuses = Effect.fn("SlosService.statuses")(function* (tenant: TenantContext) {
				yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId })
				const slos = yield* list(tenant.orgId)
				const asOfMs = yield* nowMinute
				const read = yield* reads.statuses(tenant, slos, asOfMs)
				return Arr.map(slos, (slo) => {
					const found = read.get(slo.id)
					const totals = found?.totals ?? { total: 0, good: 0 }
					return {
						slo,
						status: {
							asOfMs,
							total: totals.total,
							good: totals.good,
							samples: totals.samples ?? totals.total,
							sli: sliRatio(totals),
							budgetRemaining: budgetRemaining(totals, slo.targetPercent),
							burnWindows: found?.windows ?? [],
						} satisfies SloStatus,
					}
				})
			})

			const history = Effect.fn("SlosService.history")(function* (tenant: TenantContext, sloId: SloId) {
				yield* Effect.annotateCurrentSpan({ orgId: tenant.orgId, "maple.slo.id": sloId })
				const slo = yield* selectOne(tenant.orgId, sloId)
				const asOfMs = yield* nowMinute
				const points = yield* reads.budgetHistory(tenant, slo, asOfMs)
				return { asOfMs, bucketSeconds: 3600, points } satisfies SloHistory
			})

			return {
				list,
				get,
				create,
				update,
				delete: remove,
				status,
				attainment,
				statuses,
				history,
			} satisfies SlosServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(SloReadService.layer))
}
