/**
 * Postgres for the triage on top of Security Center findings: owners, due dates, overdue notices
 * and tickets per (org, source, findingKey), and each org's due-date policy. Every query filters
 * by org.
 */
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	Actors,
	AlertDestinations,
	SecurityFindingPolicies,
	SecurityFindingTracking,
	type SecurityFindingPolicyRow,
	type SecurityFindingTrackingRow,
} from "@maple/db/tables"
import {
	DEFAULT_SECURITY_DUE_DAYS,
	type SecurityFindingPolicy,
	SecurityFindingTrackingPersistenceError,
} from "@maple/domain/http"
import type { SecurityArea } from "@maple/domain/security-findings"
import type { ActorId, OrgId, UserId } from "@maple/primitives"
import { Number as Num, Array as Arr, Clock, Context, Effect, Layer, Option } from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { lockOrgAlertRules } from "@maple/backend-notifications/alert-persistence"
import type { MapleDb } from "@maple/db/client"

export interface TrackedFinding {
	readonly row: SecurityFindingTrackingRow
	/** The owner's user, null for an agent owner or none. */
	readonly ownerUserId: UserId | null
}

export interface FindingRef {
	readonly source: SecurityArea
	readonly findingKey: string
}

/** What a write changes; an absent field is kept. */
export interface TrackingPatch {
	readonly ownerActorId?: ActorId | null
	readonly dueAt?: number | null
	readonly overdueNotifiedDueAt?: number | null
	readonly ticket?: {
		readonly provider: string
		readonly externalId: string
		readonly identifier: string
		readonly url: string
		readonly state: string | null
	}
	readonly ticketState?: { readonly state: string | null; readonly checkedAt: number }
}

export const trackingKey = (ref: FindingRef): string => `${ref.source}:${ref.findingKey}`

export const DEFAULT_SECURITY_FINDING_POLICY: SecurityFindingPolicy = {
	dueDays: DEFAULT_SECURITY_DUE_DAYS,
	overdueDestinationIds: [],
}

const policyOf = (row: SecurityFindingPolicyRow | undefined): SecurityFindingPolicy =>
	row === undefined
		? DEFAULT_SECURITY_FINDING_POLICY
		: {
				dueDays: {
					critical: row.criticalDays,
					high: row.highDays,
					medium: row.mediumDays,
					low: row.lowDays,
				},
				overdueDestinationIds: row.overdueDestinationIds,
			}

const persistence = (message: string) => (cause: unknown) =>
	new SecurityFindingTrackingPersistenceError({ message, cause })

export interface SecurityFindingTrackingStoreApi {
	/** Every tracked finding of the org by `trackingKey`, with its owner's user. */
	readonly listTracked: (
		orgId: OrgId,
	) => Effect.Effect<ReadonlyMap<string, TrackedFinding>, SecurityFindingTrackingPersistenceError>
	readonly getTracked: (
		orgId: OrgId,
		ref: FindingRef,
	) => Effect.Effect<TrackedFinding | undefined, SecurityFindingTrackingPersistenceError>
	/** Creates the row on first write. */
	readonly patch: (
		orgId: OrgId,
		ref: FindingRef,
		patch: TrackingPatch,
		by: UserId | null,
	) => Effect.Effect<TrackedFinding, SecurityFindingTrackingPersistenceError>
	/**
	 * Claims the overdue notice for a finding's current due date. True once per due date,
	 * even across concurrent runs; a later due date can be claimed again.
	 */
	readonly claimOverdueNotice: (
		orgId: OrgId,
		ref: FindingRef,
		dueAt: number,
	) => Effect.Effect<boolean, SecurityFindingTrackingPersistenceError>
	/**
	 * Detaches the finding's ticket and bumps its generation, so the next issue gets a new id.
	 * Undefined when there was no ticket.
	 */
	readonly unlinkTicket: (
		orgId: OrgId,
		ref: FindingRef,
		by: UserId,
	) => Effect.Effect<TrackedFinding | undefined, SecurityFindingTrackingPersistenceError>
	/** Gives back a claim whose notice reached no destination, if it is still that due date's. */
	readonly releaseOverdueNotice: (
		orgId: OrgId,
		ref: FindingRef,
		dueAt: number,
	) => Effect.Effect<void, SecurityFindingTrackingPersistenceError>
	/** The caller's actor, if they ever got one; no row means they own nothing. */
	readonly userActor: (
		orgId: OrgId,
		userId: UserId,
	) => Effect.Effect<ActorId | undefined, SecurityFindingTrackingPersistenceError>
	readonly policy: (
		orgId: OrgId,
	) => Effect.Effect<SecurityFindingPolicyRow | undefined, SecurityFindingTrackingPersistenceError>
	/** None, and nothing saved, when a destination is not the org's. */
	readonly putPolicy: (
		orgId: OrgId,
		policy: SecurityFindingPolicy,
		by: UserId,
	) => Effect.Effect<Option.Option<SecurityFindingPolicy>, SecurityFindingTrackingPersistenceError>
	/** Remembers the Linear team the org last filed a finding issue in. */
	readonly rememberLinearTeam: (
		orgId: OrgId,
		teamId: string,
		by: UserId,
	) => Effect.Effect<void, SecurityFindingTrackingPersistenceError>
	/** Orgs that send overdue notices somewhere. */
	readonly policiesWithOverdueDestinations: Effect.Effect<
		ReadonlyArray<{ readonly orgId: OrgId; readonly policy: SecurityFindingPolicy }>,
		SecurityFindingTrackingPersistenceError
	>
}

export class SecurityFindingTrackingStore extends Context.Service<
	SecurityFindingTrackingStore,
	SecurityFindingTrackingStoreApi
>()("@maple/backend/services/security/SecurityFindingTrackingStore", {
	make: Effect.gen(function* () {
		const database = yield* Database

		const ownersOf = (orgId: OrgId, rows: ReadonlyArray<SecurityFindingTrackingRow>) => {
			const actorIds = Arr.dedupe(
				Arr.flatMap(rows, (row) => (row.ownerActorId === null ? [] : [row.ownerActorId])),
			)
			if (!Arr.isArrayNonEmpty(actorIds)) return Effect.succeed(new Map<ActorId, UserId | null>())
			return database
				.execute((db) =>
					db.run(
						PG.from(Actors)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.in_(...actorIds)]),
					),
				)
				.pipe(
					Effect.map(
						(actors) => new Map(Arr.map(actors, (actor) => [actor.id, actor.userId] as const)),
					),
				)
		}

		const withOwners = (orgId: OrgId, rows: ReadonlyArray<SecurityFindingTrackingRow>) =>
			Effect.map(ownersOf(orgId, rows), (owners) =>
				Arr.map(rows, (row): TrackedFinding => ({
					row,
					ownerUserId: row.ownerActorId === null ? null : (owners.get(row.ownerActorId) ?? null),
				})),
			)

		const listTracked = Effect.fn("SecurityFindingTrackingStore.listTracked")(
			function* (orgId: OrgId) {
				const rows = yield* database.execute((db) =>
					db.run(
						PG.from(SecurityFindingTracking)
							.select()
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				const tracked = yield* withOwners(orgId, rows)
				yield* Effect.annotateCurrentSpan("maple.security.tracked_findings", rows.length)
				return new Map(Arr.map(tracked, (entry) => [trackingKey(entry.row), entry] as const))
			},
			Effect.mapError(persistence("Could not read finding owners and due dates")),
		)

		const getTracked = Effect.fn("SecurityFindingTrackingStore.getTracked")(
			function* (orgId: OrgId, ref: FindingRef) {
				const rows = yield* database.execute((db) =>
					db.run(
						PG.from(SecurityFindingTracking)
							.select()
							.where(($) => [
								$.orgId.eq(orgId),
								$.source.eq(ref.source),
								$.findingKey.eq(ref.findingKey),
							])
							.limit(1),
					),
				)
				const tracked = yield* withOwners(orgId, rows)
				return tracked[0]
			},
			Effect.mapError(persistence("Could not read the finding")),
		)

		const patch = Effect.fn("SecurityFindingTrackingStore.patch")(
			function* (orgId: OrgId, ref: FindingRef, change: TrackingPatch, by: UserId | null) {
				const now = yield* Clock.currentTimeMillis
				const set = {
					...Option.match(Option.fromUndefinedOr(change.ownerActorId), {
						onNone: () => undefined,
						onSome: (ownerActorId) => ({ ownerActorId }),
					}),
					...Option.match(Option.fromUndefinedOr(change.dueAt), {
						onNone: () => undefined,
						onSome: (dueAt) => ({ dueAt }),
					}),
					...Option.match(Option.fromUndefinedOr(change.overdueNotifiedDueAt), {
						onNone: () => undefined,
						onSome: (overdueNotifiedDueAt) => ({
							overdueNotifiedDueAt,
						}),
					}),
					...Option.match(Option.fromUndefinedOr(change.ticket), {
						onNone: () => undefined,
						onSome: (ticket) => ({
							ticketProvider: ticket.provider,
							ticketExternalId: ticket.externalId,
							ticketIdentifier: ticket.identifier,
							ticketUrl: ticket.url,
							ticketState: ticket.state,
							ticketStateCheckedAt: now,
						}),
					}),
					...Option.match(Option.fromUndefinedOr(change.ticketState), {
						onNone: () => undefined,
						onSome: (ticketState) => ({
							ticketState: ticketState.state,
							ticketStateCheckedAt: ticketState.checkedAt,
						}),
					}),
					updatedAt: now,
					// A notice or a state refresh is Maple's, not a person's edit.
					...(by !== null && { updatedBy: by }),
				}
				const rows = yield* database.execute((db) =>
					db.run(
						PG.insertInto(SecurityFindingTracking)
							.values({
								orgId,
								source: ref.source,
								findingKey: ref.findingKey,
								ownerActorId: null,
								dueAt: null,
								overdueNotifiedDueAt: null,
								ticketProvider: null,
								ticketExternalId: null,
								ticketIdentifier: null,
								ticketUrl: null,
								ticketState: null,
								ticketStateCheckedAt: null,
								createdAt: now,
								updatedBy: by,
								...set,
							})
							.onConflictDoUpdate({
								target: ["orgId", "source", "findingKey"],
								set: () => set,
							})
							.returning(),
					),
				)
				const tracked = yield* withOwners(orgId, rows)
				const first = tracked[0]
				if (first === undefined) {
					return yield* new SecurityFindingTrackingPersistenceError({
						message: "The finding was not saved",
					})
				}
				return first
			},
			Effect.mapError((error) =>
				error._tag === "@maple/http/errors/SecurityFindingTrackingPersistenceError"
					? error
					: persistence("Could not save the finding")(error),
			),
		)

		const claimOverdueNotice = Effect.fn("SecurityFindingTrackingStore.claimOverdueNotice")(
			function* (orgId: OrgId, ref: FindingRef, dueAt: number) {
				const now = yield* Clock.currentTimeMillis
				const rows = yield* database.execute((db) =>
					db.run(
						PG.insertInto(SecurityFindingTracking)
							.values({
								orgId,
								source: ref.source,
								findingKey: ref.findingKey,
								ownerActorId: null,
								dueAt: null,
								overdueNotifiedDueAt: dueAt,
								ticketProvider: null,
								ticketExternalId: null,
								ticketIdentifier: null,
								ticketUrl: null,
								ticketState: null,
								ticketStateCheckedAt: null,
								createdAt: now,
								updatedAt: now,
								updatedBy: null,
							})
							.onConflictDoUpdate({
								target: ["orgId", "source", "findingKey"],
								set: () => ({ overdueNotifiedDueAt: dueAt }),
								where: ($) =>
									PG.or($.overdueNotifiedDueAt.isNull(), $.overdueNotifiedDueAt.neq(dueAt)),
							})
							.returning("findingKey"),
					),
				)
				return rows.length > 0
			},
			Effect.mapError(persistence("Could not record the overdue notice")),
		)

		const unlinkTicket = Effect.fn("SecurityFindingTrackingStore.unlinkTicket")(
			function* (orgId: OrgId, ref: FindingRef, by: UserId) {
				const current = yield* getTracked(orgId, ref)
				const externalId = current?.row.ticketExternalId ?? null
				if (current === undefined || externalId === null) return undefined
				const now = yield* Clock.currentTimeMillis
				// Only the ticket that was read: a concurrent unlink bumps the generation once.
				const rows = yield* database.execute((db) =>
					db.run(
						PG.update(SecurityFindingTracking)
							.set({
								ticketProvider: null,
								ticketExternalId: null,
								ticketIdentifier: null,
								ticketUrl: null,
								ticketState: null,
								ticketStateCheckedAt: null,
								ticketGeneration: Num.increment(current.row.ticketGeneration),
								updatedAt: now,
								updatedBy: by,
							})
							.where(($) => [
								$.orgId.eq(orgId),
								$.source.eq(ref.source),
								$.findingKey.eq(ref.findingKey),
								$.ticketExternalId.eq(externalId),
							])
							.returning(),
					),
				)
				const tracked = yield* withOwners(orgId, rows)
				return tracked[0]
			},
			Effect.mapError((error) =>
				error._tag === "@maple/http/errors/SecurityFindingTrackingPersistenceError"
					? error
					: persistence("Could not unlink the ticket")(error),
			),
		)

		const releaseOverdueNotice = Effect.fn("SecurityFindingTrackingStore.releaseOverdueNotice")(
			function* (orgId: OrgId, ref: FindingRef, dueAt: number) {
				yield* database.execute((db) =>
					db.run(
						PG.update(SecurityFindingTracking)
							.set({ overdueNotifiedDueAt: null })
							.where(($) => [
								$.orgId.eq(orgId),
								$.source.eq(ref.source),
								$.findingKey.eq(ref.findingKey),
								$.overdueNotifiedDueAt.eq(dueAt),
							]),
					),
				)
			},
			Effect.mapError(persistence("Could not release the overdue notice")),
		)

		const userActor = Effect.fn("SecurityFindingTrackingStore.userActor")(
			function* (orgId: OrgId, userId: UserId) {
				const rows = yield* database.execute((db) =>
					db.run(
						PG.from(Actors)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.type.eq("user"), $.userId.eq(userId)])
							.limit(1),
					),
				)
				return rows[0]?.id
			},
			Effect.mapError(persistence("Could not read the member")),
		)

		const policy = Effect.fn("SecurityFindingTrackingStore.policy")(
			function* (orgId: OrgId) {
				const rows = yield* database.execute((db) =>
					db.run(
						PG.from(SecurityFindingPolicies)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.limit(1),
					),
				)
				return rows[0]
			},
			Effect.mapError(persistence("Could not read the due-date policy")),
		)

		const upsertPolicy = (
			db: MapleDb,
			orgId: OrgId,
			by: UserId,
			set: Partial<Omit<SecurityFindingPolicyRow, "orgId" | "createdAt">>,
		) =>
			Effect.gen(function* () {
				const now = yield* Clock.currentTimeMillis
				const values = { ...set, updatedAt: now, updatedBy: by }
				return yield* db.run(
					PG.insertInto(SecurityFindingPolicies)
						.values({
							orgId,
							criticalDays: DEFAULT_SECURITY_DUE_DAYS.critical,
							highDays: DEFAULT_SECURITY_DUE_DAYS.high,
							mediumDays: DEFAULT_SECURITY_DUE_DAYS.medium,
							lowDays: DEFAULT_SECURITY_DUE_DAYS.low,
							overdueDestinationIds: [],
							linearTeamId: null,
							createdAt: now,
							...values,
						})
						.onConflictDoUpdate({ target: ["orgId"], set: () => values })
						.returning(),
				)
			})

		const putPolicy = Effect.fn("SecurityFindingTrackingStore.putPolicy")(
			function* (orgId: OrgId, next: SecurityFindingPolicy, by: UserId) {
				const wanted = Arr.dedupe(next.overdueDestinationIds)
				return yield* database.execute((db) =>
					db.transaction(
						Effect.gen(function* () {
							// The lock a destination delete takes, so none goes between the check and the save.
							yield* lockOrgAlertRules(db, orgId)
							const own = Arr.isReadonlyArrayNonEmpty(wanted)
								? yield* db.run(
										PG.from(AlertDestinations)
											.select("id")
											.where(($) => [$.orgId.eq(orgId), $.id.in_(...wanted)]),
									)
								: []
							if (own.length !== wanted.length) return Option.none()
							const rows = yield* upsertPolicy(db, orgId, by, {
								criticalDays: next.dueDays.critical,
								highDays: next.dueDays.high,
								mediumDays: next.dueDays.medium,
								lowDays: next.dueDays.low,
								overdueDestinationIds: wanted,
							})
							return Option.some(policyOf(rows[0]))
						}),
					),
				)
			},
			Effect.mapError(persistence("Could not save the due-date policy")),
		)

		const rememberLinearTeam = Effect.fn("SecurityFindingTrackingStore.rememberLinearTeam")(
			function* (orgId: OrgId, teamId: string, by: UserId) {
				yield* database.execute((db) => upsertPolicy(db, orgId, by, { linearTeamId: teamId }))
			},
			Effect.mapError(persistence("Could not save the Linear team")),
		)

		const policiesWithOverdueDestinations = database
			.execute((db) => db.run(PG.from(SecurityFindingPolicies).select()))
			.pipe(
				Effect.mapBoth({
					onSuccess: (rows) =>
						Arr.flatMap(rows, (row) =>
							row.overdueDestinationIds.length === 0
								? []
								: [{ orgId: row.orgId, policy: policyOf(row) }],
						),
					onFailure: persistence("Could not read due-date policies"),
				}),
				Effect.withSpan("SecurityFindingTrackingStore.policiesWithOverdueDestinations"),
			)

		return {
			listTracked,
			getTracked,
			patch,
			claimOverdueNotice,
			releaseOverdueNotice,
			unlinkTicket,
			userActor,
			policy,
			putPolicy,
			rememberLinearTeam,
			policiesWithOverdueDestinations,
		} satisfies SecurityFindingTrackingStoreApi
	}),
}) {
	/** `Database` comes from the app root. */
	static readonly layer = Layer.effect(this, this.make)
}

export { policyOf as securityFindingPolicyOf }
