import {
	IsoDateTimeString,
	type OrgId,
	ScrapeTargetEncryptionError,
	type ScrapeTargetId,
	ScrapeTargetNotFoundError,
	ScrapeTargetPersistenceError,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { ScrapeTargets, type ScrapeTargetRow } from "@maple/db/tables"
import { Effect, Option, Schema } from "effect"
import type { DatabaseApi } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import type { EnvApi } from "@maple/backend/platform/Env"
import { sealSecret, secretKeyringFromEnv, type SecretKeyring } from "@maple/backend/platform/SecretBox"
import {
	scrapeTargetCredentialsSlot,
	type ScrapeTargetCredentialsRef,
} from "@maple/backend/platform/secret-slots"

/** What resolving a target's credential reads: everything but its labels. */
export type ScrapeTargetCredentials = Omit<ScrapeTargetRow, "labelsJson">

export const toPersistenceError = makePersistenceErrorMapper(
	ScrapeTargetPersistenceError,
	"Scrape target persistence failed",
)

export const toEncryptionError = (message: string) => new ScrapeTargetEncryptionError({ message })

export const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(IsoDateTimeString)

export const loadScrapeTargetKeyring = (env: EnvApi) => secretKeyringFromEnv(env, toEncryptionError)

/** Seals credentials for the scrape target row that `ref` names. */
export const encryptScrapeTargetCredentials = (
	keyring: SecretKeyring,
	ref: ScrapeTargetCredentialsRef,
	plaintext: string,
) =>
	sealSecret(keyring, scrapeTargetCredentialsSlot, ref, plaintext, () =>
		toEncryptionError("Failed to encrypt credentials"),
	)

/** Shared tenant-scoped lookup helpers for scrape target management and runtime services. */
export const makeScrapeTargetLookup = (database: DatabaseApi) => {
	// Management and runtime share the existing telemetry names for saved queries.
	const serviceName = "ScrapeTargetsService"
	const dbExecute = makeDbExecute(database, serviceName, toPersistenceError)

	const selectById = Effect.fn(`${serviceName}.selectById`)(function* (
		orgId: OrgId,
		targetId: ScrapeTargetId,
	) {
		const rows = yield* dbExecute((db) =>
			db.run(
				PG.from(ScrapeTargets)
					.select()
					.where(($) => [$.orgId.eq(orgId), $.id.eq(targetId)])
					.limit(1),
			),
		)

		return Option.fromNullishOr(rows[0])
	})

	const requireTarget = Effect.fn(`${serviceName}.requireTarget`)(function* (
		orgId: OrgId,
		targetId: ScrapeTargetId,
	) {
		const row = yield* selectById(orgId, targetId)
		if (Option.isSome(row)) return row.value

		return yield* new ScrapeTargetNotFoundError({
			targetId,
			message: "Scrape target not found",
		})
	})

	return { dbExecute, selectById, requireTarget }
}
