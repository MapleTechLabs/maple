// A migration's emails to the person who started it: the history arrived, time to check, something is
// in the way. Each goes out once: its column is claimed before it is sent, and given back only when
// the address could not be looked up or the provider did not take it.

import * as PG from "@maple-dev/effect-orm/postgres"
import { Migrations, type MigrationRow } from "@maple/db/tables"
import { type ClerkRequestError, makeFindVerifiedMemberEmail } from "@maple/auth"
import { MIGRATION_SERVICE_SILENT_MS, MigrationUnavailableError } from "@maple/domain/migration/model"
import { checkReadyAt, firstLiveAt, movingServices, silentServiceOf } from "@maple/domain/migration/next-step"
import { type MigrationEmailProps, renderMigrationEmail } from "@maple/email/migration"
import type { MigrationId, OrgId, UserId } from "@maple/primitives"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend-platform/db-execute"
import { EmailService } from "@maple/backend-platform/EmailService"
import { Env } from "@maple/backend-platform/Env"
import { resolveOrgName } from "@maple/backend-core/org/resolve-org-name"
import { RetentionService } from "@maple/backend-core/retention/RetentionService"
import {
	Array as Arr,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	Number as Num,
	Order,
	Predicate,
	Record as Rec,
	String as Str,
} from "effect"
import {
	arrivedAndCheckEmail,
	checkEmail,
	historyEmail,
	importFailedEmail,
	serviceSilentEmail,
	utcTime,
} from "./migration-emails"
import { hasImportedHistory, loadMigrationParts, toMigrationSummary } from "./migration-view"

/** Whom an email goes to, from Clerk. */
export class MigrationEmailRecipient extends Context.Service<
	MigrationEmailRecipient,
	{
		/** Null without a verified address, and for someone who left the organization. */
		readonly verifiedEmail: (
			userId: UserId,
			orgId: OrgId,
		) => Effect.Effect<string | null, ClerkRequestError>
		readonly orgName: (orgId: OrgId) => Effect.Effect<string>
	}
>()("@maple/backend/services/MigrationEmailRecipient", {
	make: Effect.gen(function* () {
		const env = yield* Env
		return {
			verifiedEmail: makeFindVerifiedMemberEmail(env),
			orgName: (orgId: OrgId) => resolveOrgName(env, orgId),
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

type EmailColumn = "historyEmailAt" | "checkEmailAt" | "silentEmailAt"

const columnsAt = (columns: ReadonlyArray<EmailColumn>, at: number | null) =>
	Rec.fromEntries(Arr.map(columns, (column) => [column, at]))

/** When the address could not be looked up or the provider did not take an email: then at the latest. */
const TRY_AGAIN_MS = Num.multiply(15, 60_000)

export class MigrationEmailService extends Context.Service<
	MigrationEmailService,
	{
		/** Sends what is due. Answers when the next one can become due by time alone, or null. */
		readonly sendDue: (
			orgId: OrgId,
			id: MigrationId,
		) => Effect.Effect<number | null, MigrationUnavailableError>
	}
>()("@maple/backend/services/MigrationEmailService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const email = yield* EmailService
		const env = yield* Env
		const recipient = yield* MigrationEmailRecipient
		const retention = yield* RetentionService
		const unavailable = (operation: string) => (error: { readonly message: string }) =>
			new MigrationUnavailableError({ message: error.message, operation, cause: error })
		const dbExecute = makeDbExecute(database, "MigrationEmailService", unavailable("postgres"))
		const appUrl = Str.replace(/\/+$/, "")(env.MAPLE_APP_BASE_URL)

		/** Claims its columns together. Answers when to try again, or null. */
		const send = Effect.fn("MigrationEmailService.send")(function* (
			migration: MigrationRow,
			columns: Arr.NonEmptyReadonlyArray<EmailColumn>,
			content: Omit<MigrationEmailProps, "orgName">,
		) {
			yield* Effect.annotateCurrentSpan({
				"maple.org_id": migration.orgId,
				"maple.migration.id": migration.id,
				"maple.migration.email_kind": Arr.join(columns, ","),
			})
			const claimedAt = yield* Clock.currentTimeMillis
			const claim: PG.UpdateSetOf<typeof Migrations> = columnsAt(columns, claimedAt)
			const claimed = yield* dbExecute((db) =>
				db.run(
					PG.update(Migrations)
						.set(claim)
						.where(($) => [
							$.orgId.eq(migration.orgId),
							$.id.eq(migration.id),
							...Arr.map(columns, (column) => $[column].isNull()),
							$.finishedAt.isNull(),
							$.stoppedAt.isNull(),
							// Asked again: it may have been paused since it was read.
							$.importState.neq("paused"),
						])
						.returning("id"),
				),
			)
			yield* Effect.annotateCurrentSpan({ "maple.migration.email_claimed": claimed.length > 0 })
			if (claimed.length === 0) return null
			const unclaim: PG.UpdateSetOf<typeof Migrations> = columnsAt(columns, null)
			const deliver = Effect.gen(function* () {
				const to = yield* recipient.verifiedEmail(migration.createdBy, migration.orgId)
				if (to === null) {
					yield* Effect.logWarning(
						"Migration email was not sent: no member with a verified address",
					)
					return
				}
				const orgName = yield* recipient.orgName(migration.orgId)
				yield* email.send(
					to,
					`${content.title} · ${orgName}`,
					renderMigrationEmail({ ...content, orgName }),
				)
			})
			return yield* deliver.pipe(
				Effect.as(null),
				Effect.catch((error) =>
					Effect.gen(function* () {
						yield* Effect.logWarning("Migration email was not sent", error)
						if ("permanent" in error && error.permanent === true) return null
						yield* dbExecute((db) =>
							db.run(
								PG.update(Migrations)
									.set(unclaim)
									.where(($) => [
										$.orgId.eq(migration.orgId),
										$.id.eq(migration.id),
										...Arr.map(columns, (column) => $[column].eq(claimedAt)),
									]),
							),
						)
						return Num.sum(claimedAt, TRY_AGAIN_MS)
					}),
				),
			)
		})

		const sendDue = Effect.fn("MigrationEmailService.sendDue")(function* (orgId: OrgId, id: MigrationId) {
			if (!email.isConfigured) return null
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(Migrations)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							$.id.eq(id),
							$.finishedAt.isNull(),
							$.stoppedAt.isNull(),
							$.importState.neq("paused"),
						]),
				),
			)
			const migration = rows[0]
			if (migration === undefined) return null
			const now = yield* Clock.currentTimeMillis
			const parts = yield* dbExecute((db) => loadMigrationParts(db, orgId, [id]))
			const kept = yield* retention.get(orgId).pipe(Effect.mapError(unavailable("retention")))
			const summary = toMigrationSummary(migration, parts, kept.days, now)
			const { code, until } = summary.next_step
			const services = movingServices(parts.services)
			const liveAt = firstLiveAt(services)
			const checkAt = checkReadyAt({
				services,
				hasImportedHistory: hasImportedHistory(migration, parts.uploadedDays),
			})

			if (migration.importState === "failed") {
				return migration.silentEmailAt === null
					? yield* send(migration, ["silentEmailAt"], importFailedEmail(migration, appUrl))
					: null
			}
			// The email is due a second time once the items that had to wait can be compared.
			if (migration.checkStartedAt !== null) {
				if (code === "waiting_for_rest" && until !== null) {
					return DateTime.toEpochMillis(DateTime.makeUnsafe(until))
				}
				return code === "start_check" && migration.checkEmailAt === null
					? yield* send(migration, ["checkEmailAt"], checkEmail(appUrl))
					: null
			}
			if (migration.scope === "history") {
				if (code !== "start_check" || migration.historyEmailAt !== null) return null
				const arrived = historyEmail(parts, summary, "Let your agent compare it", appUrl)
				return arrived === null ? null : yield* send(migration, ["historyEmailAt"], arrived)
			}
			if (liveAt === null || checkAt === null) return null
			// A silent service may be what the import waits for, so only the others need its end.
			const isImported = migration.importState === "done"
			// A service that went live late can add days to an import that was done.
			const hasMore =
				summary.next_step.step === "history" &&
				code !== "service_silent" &&
				code !== "services_going_live" &&
				code !== "merge_pull_request"
			// Another tool may be found after the import: its history is still to come.
			const isAllRead = migration.readFinishedAt !== null
			const asksForCheck = code === "start_check" && migration.checkEmailAt === null
			const arrived =
				isImported && isAllRead && !hasMore && migration.historyEmailAt === null
					? historyEmail(
							parts,
							summary,
							checkAt > now ? `Compare from ${utcTime(checkAt)}` : null,
							appUrl,
						)
					: null
			// Often the check can start as soon as the history is in: one email then, not two at once.
			const isBoth = arrived !== null && asksForCheck
			const history = isBoth ? arrivedAndCheckEmail(arrived, appUrl) : arrived
			const historyAgainAt =
				history === null
					? null
					: yield* send(
							migration,
							isBoth ? ["historyEmailAt", "checkEmailAt"] : ["historyEmailAt"],
							history,
						)
			// Also while the agent still sends days, which the step says first.
			const silent = silentServiceOf({ services, pullRequests: parts.pullRequests }, now)
			const silentAgainAt =
				silent !== null && migration.silentEmailAt === null
					? yield* send(migration, ["silentEmailAt"], serviceSilentEmail(parts, silent, appUrl))
					: null
			const checkAgainAt =
				asksForCheck && !isBoth ? yield* send(migration, ["checkEmailAt"], checkEmail(appUrl)) : null

			const isMissing = Arr.some(services, (service) => service.liveSince === null)
			const ahead = Arr.filter(
				[
					...Arr.filter([historyAgainAt, silentAgainAt, checkAgainAt], Predicate.isNotNull),
					...(isImported && migration.checkEmailAt === null ? [checkAt] : []),
					// A service counts as silent once the two hours are over, not at their end.
					...(isMissing && migration.silentEmailAt === null
						? [Num.increment(Num.sum(liveAt, MIGRATION_SERVICE_SILENT_MS))]
						: []),
				],
				(at) => at > now,
			)
			return Arr.isReadonlyArrayNonEmpty(ahead) ? Arr.min(ahead, Order.Number) : null
		})

		return { sendDue }
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide([EmailService.layer, MigrationEmailRecipient.layer, RetentionService.layer]),
	)
}
