import {
	AlertForbiddenError,
	AlertPersistenceError,
	type AlertMemberDirectoryUnavailableError,
	AlertRuleId as AlertRuleIdSchema,
	AlertValidationError,
	EscalationChainDocument,
	EscalationChainId as EscalationChainIdSchema,
	EscalationChainInUseError,
	EscalationChainNotFoundError,
	EscalationChainsListResponse,
	IsoDateTimeString,
	escalationStepTargetIds,
	type AlertRuleId,
	type EscalationChainCreateRequest,
	type EscalationChainId,
	type EscalationChainUpdateRequest,
	type EscalationSteps,
	type OrgId,
	type UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	AlertDestinations,
	AlertRules,
	EscalationChains,
	OnCallSchedules,
	type EscalationChainRow,
} from "@maple/db/tables"
import type { MapleDb } from "@maple/db/client"
import { DateTime, Array as Arr, Context, Effect, Layer, Option, Result, Schema } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { OrgMembersService } from "@maple/backend-core/org/OrgMembersService"
import * as Policy from "@maple/domain/policy"
import {
	lockOrgAlertRules,
	makePersistenceError,
	validationError,
} from "@maple/backend-notifications/alert-persistence"
import { AlertRuntime } from "@maple/backend-notifications/AlertRuntime"
import { flowsSendingTo } from "@maple/backend-notifications/alert-flow-references"

/** Chains an org may keep; a chain is reusable across rules, so few are needed. */
const MAX_CHAINS_PER_ORG = 100

const decodeChainIdSync = Schema.decodeUnknownSync(EscalationChainIdSchema)
const decodeRuleIdSync = Schema.decodeUnknownSync(AlertRuleIdSchema)
// Only the field read here, leniently: a tier list in an older or newer shape still names its chains.
const decodeTierChainIds = Schema.decodeUnknownOption(
	Schema.Array(Schema.Struct({ escalationChainId: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
)

export interface EscalationChainsServiceApi {
	readonly list: (orgId: OrgId) => Effect.Effect<EscalationChainsListResponse, AlertPersistenceError>
	readonly get: (
		orgId: OrgId,
		chainId: EscalationChainId,
	) => Effect.Effect<EscalationChainDocument, AlertPersistenceError | EscalationChainNotFoundError>
	readonly create: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		request: EscalationChainCreateRequest,
	) => Effect.Effect<
		EscalationChainDocument,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertMemberDirectoryUnavailableError
	>
	readonly update: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		chainId: EscalationChainId,
		request: EscalationChainUpdateRequest,
	) => Effect.Effect<
		EscalationChainDocument,
		| AlertForbiddenError
		| AlertValidationError
		| AlertPersistenceError
		| AlertMemberDirectoryUnavailableError
		| EscalationChainNotFoundError
	>
	/** Refused while a rule's tier names the chain; escalations already running finish from their snapshot. */
	readonly delete: (
		orgId: OrgId,
		permissions: Policy.Grants,
		chainId: EscalationChainId,
	) => Effect.Effect<
		void,
		AlertForbiddenError | AlertPersistenceError | EscalationChainNotFoundError | EscalationChainInUseError
	>
}

const decodeIsoSync = Schema.decodeUnknownSync(IsoDateTimeString)
const iso = (ms: number) => decodeIsoSync(DateTime.formatIso(DateTime.makeUnsafe(ms)))

interface RuleRef {
	readonly id: AlertRuleId
	readonly name: string
}

/** Which rules name each chain, from every rule's tier list. */
const ruleRefsByChain = (db: MapleDb, orgId: OrgId) =>
	db
		.run(
			PG.from(AlertRules)
				.select(($) => ({ id: $.id, name: $.name, thresholdsJson: PG.undecoded($.thresholdsJson) }))
				// A retired anomaly rule cannot be edited, so it must not hold a chain in place.
				.where(($) => [$.orgId.eq(orgId), $.signalType.neq("anomaly")]),
		)
		.pipe(
			Effect.map((rows) => {
				const refs = new Map<string, Array<RuleRef>>()
				Arr.forEach(rows, (row) => {
					const chainIds = Option.match(decodeTierChainIds(row.thresholdsJson), {
						onNone: () => [],
						onSome: (tiers) =>
							Arr.dedupe(
								Arr.filterMap(tiers, (tier) =>
									tier.escalationChainId == null
										? Result.failVoid
										: Result.succeed(tier.escalationChainId),
								),
							),
					})
					Arr.forEach(chainIds, (chainId) => {
						refs.set(chainId, [
							...(refs.get(chainId) ?? []),
							{ id: decodeRuleIdSync(row.id), name: row.name },
						])
					})
				})
				return refs
			}),
		)

const toDocument = (row: EscalationChainRow, refs: ReadonlyArray<RuleRef>) =>
	new EscalationChainDocument({
		id: row.id,
		name: row.name,
		description: row.description,
		steps: row.stepsJson,
		repeatCount: row.repeatCount,
		ruleIds: Arr.map(refs, (ref) => ref.id),
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	})

export class EscalationChainsService extends Context.Service<
	EscalationChainsService,
	EscalationChainsServiceApi
>()("@maple/backend/services/alerts/EscalationChainsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const runtime = yield* AlertRuntime
		const orgMembers = yield* OrgMembersService
		const dbExecute = makeDbExecute(database, "EscalationChainsService", makePersistenceError)

		const requireManage = (permissions: Policy.Grants) =>
			Policy.check(
				permissions,
				"oncall:manage",
				(denial) =>
					new AlertForbiddenError({
						message: denial.message,
					}),
			)

		const findRow = (db: MapleDb, orgId: OrgId, chainId: EscalationChainId) =>
			db
				.run(
					PG.from(EscalationChains)
						.select()
						.where(($) => [$.orgId.eq(orgId), $.id.eq(chainId)])
						.limit(1),
				)
				.pipe(
					Effect.flatMap((rows) =>
						Arr.match(rows, {
							onEmpty: () =>
								Effect.fail(
									new EscalationChainNotFoundError({
										message: "Escalation chain not found",
										chainId,
									}),
								),
							onNonEmpty: ([row]) => Effect.succeed(row),
						}),
					),
				)

		// The org's advisory lock: rule writes and destination deletion take it around their reference checks.
		const lockOrg = lockOrgAlertRules

		/** Under the org lock, so a destination or schedule cannot be deleted between check and write. */
		const requireTargets = (db: MapleDb, orgId: OrgId, steps: EscalationSteps) =>
			Effect.gen(function* () {
				const { destinationIds, scheduleIds } = escalationStepTargetIds(steps)
				const [destinations, schedules] = yield* Effect.all([
					destinationIds.length === 0
						? Effect.succeed([])
						: db.run(
								PG.from(AlertDestinations)
									.select("id")
									.where(($) => [$.orgId.eq(orgId), $.id.in_(...destinationIds)]),
							),
					scheduleIds.length === 0
						? Effect.succeed([])
						: db.run(
								PG.from(OnCallSchedules)
									.select("id")
									.where(($) => [$.orgId.eq(orgId), $.id.in_(...scheduleIds)]),
							),
				])
				if (destinations.length < destinationIds.length) {
					return yield* validationError(
						"An escalation step names a destination that does not exist",
					)
				}
				if (schedules.length < scheduleIds.length) {
					return yield* validationError(
						"An escalation step names an on-call schedule that does not exist",
					)
				}
			})

		/** Paged users must be members; skipped where there is no member directory (self-hosted). */
		const requireMembers = (orgId: OrgId, steps: EscalationSteps) => {
			const { userIds } = escalationStepTargetIds(steps)
			return userIds.length === 0
				? Effect.void
				: orgMembers.resolveMembers(orgId, userIds).pipe(
						Effect.asVoid,
						Effect.catchTags({
							"@maple/http/errors/AlertMemberDirectoryNotConfiguredError": () => Effect.void,
							"@maple/http/errors/AlertRecipientSelectionError": (error) =>
								Effect.fail(
									validationError(
										`An escalation step names users who are not members of this workspace: ${Arr.join(error.unknownUserIds, ", ")}`,
									),
								),
						}),
					)
		}

		const list = Effect.fn("EscalationChainsService.list")(function* (orgId: OrgId) {
			const [rows, refs] = yield* dbExecute((db) =>
				Effect.all([
					db.run(
						PG.from(EscalationChains)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["name", "asc"])
							.limit(MAX_CHAINS_PER_ORG),
					),
					ruleRefsByChain(db, orgId),
				]),
			)
			return new EscalationChainsListResponse({
				chains: Arr.map(rows, (row) => toDocument(row, refs.get(row.id) ?? [])),
			})
		})

		const get = Effect.fn("EscalationChainsService.get")(function* (
			orgId: OrgId,
			chainId: EscalationChainId,
		) {
			const [row, refs] = yield* dbExecute((db) =>
				Effect.all([findRow(db, orgId, chainId), ruleRefsByChain(db, orgId)]),
			)
			return toDocument(row, refs.get(row.id) ?? [])
		})

		const create = Effect.fn("EscalationChainsService.create")(function* (
			orgId: OrgId,
			userId: UserId,
			permissions: Policy.Grants,
			request: EscalationChainCreateRequest,
		) {
			yield* requireManage(permissions)
			yield* requireMembers(orgId, request.steps)
			const nowMs = yield* runtime.now
			const id = decodeChainIdSync(runtime.makeUuid())
			const row = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* lockOrg(db, orgId)
						const existing = yield* db.run(
							PG.from(EscalationChains)
								.select("id")
								.where(($) => [$.orgId.eq(orgId)])
								.limit(MAX_CHAINS_PER_ORG),
						)
						if (existing.length >= MAX_CHAINS_PER_ORG) {
							return yield* validationError(
								`Organizations may have at most ${MAX_CHAINS_PER_ORG} escalation chains`,
							)
						}
						yield* requireTargets(db, orgId, request.steps)
						const [inserted] = yield* db.run(
							PG.insertInto(EscalationChains)
								.values({
									id,
									orgId,
									name: request.name,
									description: request.description ?? null,
									stepsJson: request.steps,
									repeatCount: request.repeatCount ?? 0,
									createdAt: nowMs,
									updatedAt: nowMs,
									createdBy: userId,
									updatedBy: userId,
								})
								.returning(),
						)
						return inserted
					}),
				),
			)
			if (row === undefined) {
				return yield* new AlertPersistenceError({ message: "Escalation chain was not created" })
			}
			return toDocument(row, [])
		})

		const update = Effect.fn("EscalationChainsService.update")(function* (
			orgId: OrgId,
			userId: UserId,
			permissions: Policy.Grants,
			chainId: EscalationChainId,
			request: EscalationChainUpdateRequest,
		) {
			yield* requireManage(permissions)
			if (request.steps !== undefined) yield* requireMembers(orgId, request.steps)
			const nowMs = yield* runtime.now
			const [row, refs] = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						yield* lockOrg(db, orgId)
						yield* findRow(db, orgId, chainId)
						if (request.steps !== undefined) yield* requireTargets(db, orgId, request.steps)
						const [updated] = yield* db.run(
							PG.update(EscalationChains)
								.set({
									...Option.match(Option.fromUndefinedOr(request.name), {
										onNone: () => undefined,
										onSome: (name) => ({ name }),
									}),
									...Option.match(Option.fromUndefinedOr(request.description), {
										onNone: () => undefined,
										onSome: (description) => ({ description }),
									}),
									...Option.match(Option.fromUndefinedOr(request.steps), {
										onNone: () => undefined,
										onSome: (steps) => ({ stepsJson: steps }),
									}),
									...Option.match(Option.fromUndefinedOr(request.repeatCount), {
										onNone: () => undefined,
										onSome: (repeatCount) => ({ repeatCount }),
									}),
									updatedAt: nowMs,
									updatedBy: userId,
								})
								.where(($) => [$.orgId.eq(orgId), $.id.eq(chainId)])
								.returning(),
						)
						if (updated === undefined) {
							return yield* new EscalationChainNotFoundError({
								message: "Escalation chain not found",
								chainId,
							})
						}
						return [updated, yield* ruleRefsByChain(db, orgId)] as const
					}),
				),
			)
			return toDocument(row, refs.get(row.id) ?? [])
		})

		const remove = Effect.fn("EscalationChainsService.delete")(function* (
			orgId: OrgId,
			permissions: Policy.Grants,
			chainId: EscalationChainId,
		) {
			yield* requireManage(permissions)
			yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						// Rule writes check their chains under this lock, so no rule can commit a reference
						// between this scan and the delete.
						yield* lockOrg(db, orgId)
						yield* findRow(db, orgId, chainId)
						const refs = (yield* ruleRefsByChain(db, orgId)).get(chainId) ?? []
						if (refs.length > 0) {
							return yield* new EscalationChainInUseError({
								message: `Escalation chain is still used by alert rules: ${Arr.join(
									Arr.map(refs, (ref) => ref.name),
									", ",
								)}`,
								chainId,
								ruleIds: Arr.map(refs, (ref) => ref.id),
								ruleNames: Arr.map(refs, (ref) => ref.name),
							})
						}
						const flowNames = yield* flowsSendingTo(db, orgId, {
							kind: "page",
							escalation_chain_id: chainId,
						})
						if (flowNames.length > 0) {
							return yield* new EscalationChainInUseError({
								message: `Escalation chain is still used by alert flows: ${Arr.join(flowNames, ", ")}`,
								chainId,
								ruleIds: [],
								ruleNames: [],
							})
						}
						yield* db.run(
							PG.deleteFrom(EscalationChains).where(($) => [
								$.orgId.eq(orgId),
								$.id.eq(chainId),
							]),
						)
					}),
				),
			)
		})

		return { list, get, create, update, delete: remove } satisfies EscalationChainsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(OrgMembersService.layer))
}
