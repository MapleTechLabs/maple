import { HttpApiBuilder } from "effect/http-api"
import type { HttpServerRequest } from "effect/http"
import { HttpIncomingMessage } from "effect/http"
import { CurrentTenant } from "@maple/domain/http"
import { MapleApiV2, V2InsufficientPermissions } from "@maple/domain/http/v2"
import { MigrationInvalidError, MigrationsDisabledError } from "@maple/domain/migration/model"
import { MIGRATION_FILE_LIMITS } from "@maple/domain/migration/spec"
import * as Policy from "@maple/domain/policy"
import { ByteSize, Effect, Option } from "effect"
import { MigrationFilesService } from "@maple/backend-core/migration/import/MigrationFilesService"
import { OrganizationFeatureFlagsService } from "@maple/backend-core/org/OrganizationFeatureFlagsService"

const tooLarge = () =>
	new MigrationInvalidError({
		message: "The file is larger than 8 MiB compressed. Split the day into more parts.",
	})

/** The body, refused by its `Content-Length` before it is read, and cut off at the limit without one. */
const readFile = (
	request: HttpServerRequest.HttpServerRequest,
): Effect.Effect<Uint8Array, MigrationInvalidError> =>
	Effect.gen(function* () {
		const declared = Option.map(Option.fromNullishOr(request.headers["content-length"]), Number)
		if (Option.isSome(declared) && declared.value > MIGRATION_FILE_LIMITS.compressedBytes) {
			return yield* tooLarge()
		}
		const buffer = yield* request.arrayBuffer.pipe(
			Effect.provideService(
				HttpIncomingMessage.MaxBodySize,
				ByteSize.bytes(MIGRATION_FILE_LIMITS.compressedBytes),
			),
			Effect.mapError((error) =>
				error.reason._tag === "RequestParseError" && error.reason.reason === "BodyTooLarge"
					? tooLarge()
					: new MigrationInvalidError({ message: "The request body could not be read." }),
			),
		)
		return new Uint8Array(buffer)
	})

export const HttpV2MigrationFilesLive = HttpApiBuilder.group(MapleApiV2, "migrationFiles", (handlers) =>
	Effect.gen(function* () {
		const files = yield* MigrationFilesService
		const featureFlags = yield* OrganizationFeatureFlagsService

		/** The caller's tenant, once its org has migrations and the caller may run one. */
		const migratingTenant = Effect.gen(function* () {
			const tenant = yield* CurrentTenant.Context
			const flags = yield* featureFlags.flags(tenant.orgId)
			if (!flags.migrations) {
				return yield* new MigrationsDisabledError({
					message: "Migrations are not available to this organization yet.",
				})
			}
			yield* Policy.check(tenant.permissions, "integrations:manage", (denial) =>
				V2InsufficientPermissions.make(denial.message),
			)
			return tenant
		})

		return (
			handlers
				// Raw, so an oversized body is refused before it is buffered into the isolate.
				.handleRaw("upload", ({ params, query, request }) =>
					Effect.gen(function* () {
						const tenant = yield* migratingTenant
						return yield* files.upload(tenant.orgId, params.id, {
							tool: query.tool,
							signal: query.signal,
							day: query.day,
							part: query.part,
							checkOnly: query.check_only === "true",
							bytes: yield* readFile(request),
						})
					}),
				)
				.handle("completeDays", ({ params, payload }) =>
					Effect.gen(function* () {
						const tenant = yield* migratingTenant
						const data = yield* files.completeDays(tenant.orgId, params.id, payload)
						return { object: "list" as const, data }
					}),
				)
		)
	}),
)
