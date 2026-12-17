import type { MapleDb, MapleDbError } from "@maple/db/client"
import * as PG from "@maple-dev/effect-orm/postgres"
import { AlertDestinations } from "@maple/db/tables"
import type { AlertDestinationId, OrgId, UserId } from "@maple/domain/http"
import { Array as Arr, Clock, Context, Effect, Layer, Option, Schema } from "effect"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { Env } from "@maple/backend/platform/Env"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { openSecret, sealSecret, secretKeyringFromEnv } from "@maple/backend/platform/SecretBox"
import { alertDestinationSecretSlot } from "@maple/backend/platform/secret-slots"
import { emailPublicConfig, emailSecretConfig } from "./AlertDestinationConfig"
import { DestinationPublicConfigSchema, SecretConfigFromJson } from "./AlertDestinationHydration"

export const CREATOR_LEFT_REASON = "Creator left the organization"
export const LAST_RECIPIENT_LEFT_REASON = "Last recipient left the organization"

export class AlertDestinationRevocationError extends Schema.TaggedError<AlertDestinationRevocationError>()(
	"@maple/backend/errors/AlertDestinationRevocationError",
	{
		message: Schema.String,
		orgId: Schema.optionalKey(Schema.String),
		cause: Schema.optionalKey(Schema.String),
	},
) {}

export interface DisabledAlertDestination {
	readonly id: AlertDestinationId
	readonly orgId: OrgId
}

export interface AlertDestinationRevocationApi {
	/**
	 * A webhook or chat destination the member pointed somewhere keeps delivering the org's alerts
	 * there. Disabled inside the caller's transaction with a reason so an admin can re-enable it.
	 */
	readonly disableCreatedBy: (
		db: MapleDb,
		orgId: OrgId | null,
		userId: UserId,
		now: number,
	) => Effect.Effect<ReadonlyArray<DisabledAlertDestination>, MapleDbError>
	/**
	 * Email destinations store a snapshot of resolved member addresses inside the encrypted secret
	 * config, so a removed member keeps receiving alerts until somebody re-saves the destination by
	 * hand. Rewrite both halves of the config with that member dropped, locking each destination
	 * `FOR UPDATE` in its own transaction.
	 *
	 * A destination left with zero members is disabled rather than deleted: the rules pointing at
	 * it stay valid, and an admin sees why it went quiet.
	 */
	readonly stripFromEmailDestinations: (
		orgId: OrgId | null,
		userId: UserId,
	) => Effect.Effect<number, AlertDestinationRevocationError>
}

const toRevocationError = (error: unknown) =>
	new AlertDestinationRevocationError({
		message: error instanceof Error ? error.message : "Alert destination revocation failed",
	})

const decodePublicConfig = Schema.decodeUnknownOption(DestinationPublicConfigSchema)
const decodeSecretConfig = Schema.decodeOption(SecretConfigFromJson)
const encodeSecretConfig = Schema.encodeEffect(SecretConfigFromJson)

const make = Effect.gen(function* () {
	const database = yield* Database
	const env = yield* Env
	const dbExecute = makeDbExecute(database, "AlertDestinationRevocation", toRevocationError)

	const keyring = yield* secretKeyringFromEnv(
		env,
		(message) => new AlertDestinationRevocationError({ message }),
	)

	const disableCreatedBy: AlertDestinationRevocationApi["disableCreatedBy"] = (db, orgId, userId, now) =>
		db.run(
			PG.update(AlertDestinations)
				.set({ enabled: false, disabledAt: now, disabledReason: CREATOR_LEFT_REASON, updatedAt: now })
				.where(($) => [
					orgId === null ? undefined : $.orgId.eq(orgId),
					$.createdBy.eq(userId),
					$.type.neq("email"),
					$.enabled.eq(true),
				])
				.returning("id", "orgId"),
		)

	const stripFromEmailDestinations = Effect.fn("AlertDestinationRevocation.stripFromEmailDestinations")(
		function* (orgId: OrgId | null, userId: UserId) {
			const candidates = yield* dbExecute((db) =>
				db.run(
					PG.from(AlertDestinations)
						.select("id", "orgId")
						.where(($) => [orgId === null ? undefined : $.orgId.eq(orgId), $.type.eq("email")]),
				),
			)
			const outcomes = yield* Effect.forEach(candidates, (candidate) =>
				dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const [row] = yield* db.run(
								PG.from(AlertDestinations)
									.select()
									.where(($) => [
										$.id.eq(candidate.id),
										$.orgId.eq(candidate.orgId),
										$.type.eq("email"),
									])
									.forUpdate()
									.limit(1),
							)
							if (row === undefined) return false

							const ref = { orgId: row.orgId, id: row.id }
							const secretJson = yield* openSecret(
								keyring,
								alertDestinationSecretSlot,
								ref,
								{ ciphertext: row.secretCiphertext, iv: row.secretIv, tag: row.secretTag },
								() =>
									new AlertDestinationRevocationError({
										message: `Could not decrypt alert destination ${row.id}`,
										...(orgId === null ? undefined : { orgId }),
									}),
							)
							const secret = decodeSecretConfig(secretJson)
							if (secret._tag === "None" || secret.value.type !== "email") return false
							const remaining = Arr.filter(
								secret.value.members,
								(member) => member.userId !== userId,
							)
							if (remaining.length === secret.value.members.length) return false

							const nextSecret = emailSecretConfig(remaining)
							const nextSecretJson = yield* encodeSecretConfig(nextSecret).pipe(
								Effect.mapError(
									() =>
										new AlertDestinationRevocationError({
											message: `Could not encode alert destination ${row.id}`,
											...(orgId === null ? undefined : { orgId }),
										}),
								),
							)
							const encrypted = yield* sealSecret(
								keyring,
								alertDestinationSecretSlot,
								ref,
								nextSecretJson,
								(message) =>
									new AlertDestinationRevocationError({
										message,
										...(orgId === null ? undefined : { orgId }),
									}),
							)
							const nextPublic = emailPublicConfig(
								remaining,
								Option.getOrUndefined(decodePublicConfig(row.configJson)),
							)
							const now = yield* Clock.currentTimeMillis
							yield* db.run(
								PG.update(AlertDestinations)
									.set({
										configJson: nextPublic,
										secretCiphertext: encrypted.ciphertext,
										secretIv: encrypted.iv,
										secretTag: encrypted.tag,
										updatedAt: now,
										...(remaining.length === 0
											? {
													enabled: false,
													disabledAt: now,
													disabledReason: LAST_RECIPIENT_LEFT_REASON,
												}
											: undefined),
									})
									.where(($) => [$.id.eq(row.id), $.orgId.eq(row.orgId)]),
							)
							return true
						}),
					),
				),
			)
			return Arr.filter(outcomes, Boolean).length
		},
	)

	return {
		disableCreatedBy,
		stripFromEmailDestinations,
	} satisfies AlertDestinationRevocationApi
})

export class AlertDestinationRevocation extends Context.Service<
	AlertDestinationRevocation,
	AlertDestinationRevocationApi
>()("@maple/backend/services/alerts/AlertDestinationRevocation", { make }) {
	static readonly layer = Layer.effect(this, this.make)
}
