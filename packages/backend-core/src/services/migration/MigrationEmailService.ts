// A migration's emails to the person who started it: the history arrived, time to check, something is
// in the way. Each at most once: its column is claimed before it is sent, and never given back.

import * as PG from "@maple-dev/effect-orm/postgres"
import { Migrations, type MigrationRow } from "@maple/db/tables"
import { makeGetVerifiedPrimaryEmail } from "@maple/auth"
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
import { Array as Arr, Clock, Context, Effect, Layer, Number as Num, Order, String as Str } from "effect"
import { checkEmail, historyEmail, importFailedEmail, serviceSilentEmail } from "./migration-emails"
import { loadMigrationParts, toMigrationSummary } from "./migration-view"

/** Whom an email goes to, from Clerk. */
export class MigrationEmailRecipient extends Context.Service<
	MigrationEmailRecipient,
	{
		/** Null without a verified address. */
		readonly verifiedEmail: (userId: UserId) => Effect.Effect<string | null>
		readonly orgName: (orgId: OrgId) => Effect.Effect<string>
	}
>()("@maple/backend/services/MigrationEmailRecipient", {
	make: Effect.gen(function* () {
		const env = yield* Env
		return {
			verifiedEmail: makeGetVerifiedPrimaryEmail(env),
			orgName: (orgId: OrgId) => resolveOrgName(env, orgId),
		}
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}

type EmailColumn = "historyEmailAt" | "checkEmailAt" | "silentEmailAt"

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

		const send = Effect.fn("MigrationEmailService.send")(function* (
			migration: MigrationRow,
			column: EmailColumn,
			content: Omit<MigrationEmailProps, "orgName">,
		) {
			yield* Effect.annotateCurrentSpan({
				"maple.org_id": migration.orgId,
				"maple.migration.id": migration.id,
				"maple.migration.email_kind": column,
			})
			const claim: PG.UpdateSetOf<typeof Migrations> = { [column]: yield* Clock.currentTimeMillis }
			const claimed = yield* dbExecute((db) =>
				db.run(
					PG.update(Migrations)
						.set(claim)
						.where(($) => [
							$.orgId.eq(migration.orgId),
							$.id.eq(migration.id),
							$[column].isNull(),
							$.finishedAt.isNull(),
							$.stoppedAt.isNull(),
							// Asked again: it may have been paused since it was read.
							$.importState.neq("paused"),
						])
						.returning("id"),
				),
			)
			yield* Effect.annotateCurrentSpan({ "maple.migration.email_claimed": claimed.length > 0 })
			if (claimed.length === 0) return
			const to = yield* recipient.verifiedEmail(migration.createdBy)
			if (to === null) {
				return yield* Effect.logWarning("Migration email was not sent: no verified address")
			}
			const orgName = yield* recipient.orgName(migration.orgId)
			yield* email
				.send(to, `${content.title} · ${orgName}`, renderMigrationEmail({ ...content, orgName }))
				.pipe(Effect.catch((error) => Effect.logWarning("Migration email was not sent", error)))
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
			const { code } = summary.next_step
			const services = movingServices(parts.services)
			const liveAt = firstLiveAt(services)
			const checkAt = checkReadyAt(services)

			if (code === "import_failed" && migration.silentEmailAt === null) {
				yield* send(migration, "silentEmailAt", importFailedEmail(migration, appUrl))
			}
			if (
				migration.importState === "failed" ||
				migration.checkStartedAt !== null ||
				liveAt === null ||
				checkAt === null
			) {
				return null
			}
			// A silent service may be what the import waits for, so only the others need its end.
			const isImported = migration.importState === "done"
			// A service that went live late can add days to an import that was done.
			const hasMore =
				summary.next_step.step === "import" &&
				code !== "service_silent" &&
				code !== "merge_pull_request"
			const history =
				isImported && !hasMore && migration.historyEmailAt === null
					? historyEmail(parts, summary, checkAt > now ? checkAt : null, appUrl)
					: null
			if (history !== null) yield* send(migration, "historyEmailAt", history)
			// Also while the agent still sends days, which the step says first.
			const silent = silentServiceOf({ services, pullRequests: parts.pullRequests }, now)
			if (silent !== null && migration.silentEmailAt === null) {
				yield* send(migration, "silentEmailAt", serviceSilentEmail(parts, silent, appUrl))
			}
			if (code === "start_check" && migration.checkEmailAt === null) {
				yield* send(migration, "checkEmailAt", checkEmail(appUrl))
			}

			const isMissing = Arr.some(services, (service) => service.liveSince === null)
			const ahead = Arr.filter(
				[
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
