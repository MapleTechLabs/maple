// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import { randomUUID } from "node:crypto"
import {
	IsoDateTimeString,
	OrgId,
	SCRAPE_TARGET_REDACTED_VALUE,
	ScrapeAuthType,
	ScrapeIntervalSeconds,
	ScrapeTargetDeleteResponse,
	ScrapeTargetEncryptionError,
	ScrapeTargetId,
	ScrapeTargetLimitReachedError,
	ScrapeTargetNotFoundError,
	ScrapeTargetPersistenceError,
	ScrapeTargetResponse,
	ScrapeTargetStoredConfigInvalidError,
	ScrapeTargetsListResponse,
	ScrapeTargetType,
	ScrapeTargetValidationError,
	type CreateScrapeTargetRequest,
	type UpdateScrapeTargetRequest,
} from "@maple/domain/http"
import { urlHoldsRedaction } from "@maple/domain/url-redaction"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	ScrapeTargetChecks,
	ScrapeTargets,
	type ScrapeTargetCheckRow,
	type ScrapeTargetRow,
} from "@maple/db/tables"
import {
	Array as Arr,
	Clock,
	Context,
	DateTime,
	Effect,
	Layer,
	Number as Num,
	Option,
	Record as Rec,
	Schema,
	String as Str,
} from "effect"
import { Database } from "@maple/backend-platform/DatabaseLive"
import { Env } from "@maple/backend-platform/Env"
import {
	BasicCredentialsSchema,
	BearerCredentialsSchema,
	TokenCredentialsSchema,
} from "@maple/backend-core/auth/scrape-auth"
import { validateExternalUrl } from "@maple/safe-fetch"
import { DiscoveryConfigSchema } from "./planetscale/discovery-config"
import { PlanetScaleDiscoveryCache, planetScaleDiscoveryUrl } from "./PlanetScaleDiscoveryService"
import {
	createIntegrationSource,
	deleteSourcesOf,
	integrationSourceName,
} from "@maple/backend-core/org/integration-sources"
import {
	decodeIsoDateTimeStringSync,
	encryptScrapeTargetCredentials,
	loadScrapeTargetKeyring,
	makeScrapeTargetLookup,
	type ScrapeTargetCredentials,
} from "./scrape-target-store"

type ScrapeTargetSet = PG.UpdateSetOf<typeof ScrapeTargets>
type MutableScrapeTargetSet = { -readonly [K in keyof ScrapeTargetSet]: ScrapeTargetSet[K] }

/**
 * Mutation options for the scrape-target write paths. Integration-owned rows
 * (`managedBy` set) are refused by default so a generic `scrape_targets:write`
 * caller cannot delete, disable, or re-credential a row an integration owns;
 * the owning integration passes `allowManaged` for its own writes. On create it
 * only skips the per-org limit; the integration still sets `managedBy` itself.
 */
export interface ScrapeTargetMutationOptions {
	readonly allowManaged?: boolean
}

export interface ScrapeTargetsServiceApi {
	readonly list: (
		orgId: OrgId,
	) => Effect.Effect<
		ScrapeTargetsListResponse,
		ScrapeTargetPersistenceError | ScrapeTargetStoredConfigInvalidError
	>
	readonly get: (
		orgId: OrgId,
		targetId: ScrapeTargetId,
	) => Effect.Effect<
		ScrapeTargetResponse,
		ScrapeTargetNotFoundError | ScrapeTargetPersistenceError | ScrapeTargetStoredConfigInvalidError
	>
	/** Persists only. Use createAndProbeScrapeTarget for API, MCP and managed target creation. */
	readonly create: (
		orgId: OrgId,
		request: CreateScrapeTargetRequest,
		options?: ScrapeTargetMutationOptions,
	) => Effect.Effect<
		ScrapeTargetResponse,
		| ScrapeTargetValidationError
		| ScrapeTargetPersistenceError
		| ScrapeTargetEncryptionError
		| ScrapeTargetLimitReachedError
	>
	readonly update: (
		orgId: OrgId,
		targetId: ScrapeTargetId,
		request: UpdateScrapeTargetRequest,
		options?: ScrapeTargetMutationOptions,
	) => Effect.Effect<
		ScrapeTargetResponse,
		| ScrapeTargetNotFoundError
		| ScrapeTargetValidationError
		| ScrapeTargetPersistenceError
		| ScrapeTargetEncryptionError
		| ScrapeTargetStoredConfigInvalidError
	>
	readonly delete: (
		orgId: OrgId,
		targetId: ScrapeTargetId,
		options?: ScrapeTargetMutationOptions,
	) => Effect.Effect<
		ScrapeTargetDeleteResponse,
		ScrapeTargetNotFoundError | ScrapeTargetValidationError | ScrapeTargetPersistenceError
	>
	/**
	 * Delete a target the calling integration owns, skipping the managed-ownership
	 * guard rather than opting out of it with a flag.
	 *
	 * `delete(…, { allowManaged: true })` could not fire `ScrapeTargetValidationError`
	 * but still declared it, which left every integration caller either widening its
	 * own contract with an impossible 400 or killing the branch as a defect. The
	 * caller is responsible for having checked `managedBy` first.
	 */
	readonly deleteManaged: (
		orgId: OrgId,
		targetId: ScrapeTargetId,
	) => Effect.Effect<ScrapeTargetDeleteResponse, ScrapeTargetNotFoundError | ScrapeTargetPersistenceError>
	readonly listChecks: (
		orgId: OrgId,
		targetId: ScrapeTargetId,
		query: {
			readonly startTime?: number
			readonly endTime?: number
			readonly limit?: number
			readonly offset?: number
		},
	) => Effect.Effect<
		ReadonlyArray<ScrapeTargetCheckRow>,
		ScrapeTargetNotFoundError | ScrapeTargetPersistenceError
	>
}

const decodeTargetIdSync = Schema.decodeUnknownSync(ScrapeTargetId)
const decodeScrapeIntervalSecondsSync = Schema.decodeUnknownSync(ScrapeIntervalSeconds)
const encodeJsonSync = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))
const ScrapeLabelsSchema = Schema.Record(Schema.String, Schema.String)

/**
 * User-created targets one org may hold, enabled or not. Every org's scrapes
 * share one scraper; this keeps one org from registering targets without bound.
 * Integration-owned rows are bounded by their integration and not counted.
 */
export const MAX_SCRAPE_TARGETS_PER_ORG = 50

const targetLimitReached = () =>
	new ScrapeTargetLimitReachedError({
		message: `This organization already has ${MAX_SCRAPE_TARGETS_PER_ORG} scrape targets, the most one organization can have. Delete one to add another.`,
		limit: MAX_SCRAPE_TARGETS_PER_ORG,
	})

/** Cap pattern lists so a target config stays small and bounded. */
const MAX_BRANCH_PATTERNS = 50
const MAX_BRANCH_PATTERN_LENGTH = 200

/** Trim, drop blanks, and de-duplicate a branch glob list from a request. */
const normalizeBranchPatterns = (patterns: ReadonlyArray<string> | undefined): string[] => {
	if (!patterns) return []
	const seen = new Set<string>()
	for (const raw of patterns) {
		const pattern = Str.trim(raw)
		if (pattern.length > 0) seen.add(pattern)
	}
	return [...seen]
}

const decodeAuthTypeEffect = Schema.decodeUnknownEffect(ScrapeAuthType)

const validateAuthType = (authType: string | undefined) => {
	if (authType === undefined) return Effect.undefined
	return decodeAuthTypeEffect(authType).pipe(
		Effect.mapError(
			() =>
				new ScrapeTargetValidationError({
					message: `Invalid auth type: "${authType}". Must be one of: none, bearer, basic, token, planetscale_oauth`,
				}),
		),
	)
}

/** Auth types that store no credentials on the row. */
const isCredentialLessAuthType = (authType: string): boolean =>
	authType === "none" || authType === "planetscale_oauth" || authType === "supabase_oauth"

/** Supabase targets exist only as rows the Supabase integration provisions. */
const SUPABASE_MANAGED_ONLY =
	"Supabase scrape targets are managed by the Supabase integration; connect Supabase to scrape a project"

const validateAuthCredentials = (
	authType: string,
	authCredentials: string | null | undefined,
): Effect.Effect<string, ScrapeTargetValidationError> => {
	if (!authCredentials) {
		return Effect.fail(
			new ScrapeTargetValidationError({
				message: `Credentials are required for auth type "${authType}"`,
			}),
		)
	}

	const schema =
		authType === "bearer"
			? BearerCredentialsSchema
			: authType === "token"
				? TokenCredentialsSchema
				: BasicCredentialsSchema
	return Schema.decodeEffect(Schema.fromJsonString(schema))(authCredentials).pipe(
		Effect.mapError(
			() =>
				new ScrapeTargetValidationError({
					message:
						authType === "bearer"
							? 'Bearer auth credentials must include a "token" string field'
							: authType === "token"
								? 'Service token credentials must include "tokenId" and "tokenSecret" string fields'
								: 'Basic auth credentials must include "username" and "password" string fields',
				}),
		),
		Effect.as(authCredentials),
	)
}

const storedConfigInvalid = (
	row: ScrapeTargetCredentials,
	component: ScrapeTargetStoredConfigInvalidError["component"],
	cause: unknown,
) =>
	new ScrapeTargetStoredConfigInvalidError({
		rawTargetId: row.id,
		component,
		message: `Stored scrape target ${component} is invalid`,
		cause,
	})

const decodeStored = <A, E>(
	row: ScrapeTargetCredentials,
	component: ScrapeTargetStoredConfigInvalidError["component"],
	decode: (value: unknown) => Effect.Effect<A, E>,
	value: unknown,
): Effect.Effect<A, ScrapeTargetStoredConfigInvalidError> =>
	decode(value).pipe(Effect.mapError((cause) => storedConfigInvalid(row, component, cause)))

const rowToResponse = Effect.fn("ScrapeTargetsService.rowToResponse")(function* (row: ScrapeTargetRow) {
	const id = yield* decodeStored(row, "id", Schema.decodeUnknownEffect(ScrapeTargetId), row.id)
	const targetType = yield* decodeStored(
		row,
		"target_type",
		Schema.decodeUnknownEffect(ScrapeTargetType),
		row.targetType,
	)
	const discoveryConfig =
		targetType === "planetscale"
			? yield* decodeStored(
					row,
					"discovery_config",
					Schema.decodeUnknownEffect(DiscoveryConfigSchema),
					row.discoveryConfigJson,
				)
			: null
	const scrapeIntervalSeconds = yield* decodeStored(
		row,
		"scrape_interval",
		Schema.decodeUnknownEffect(ScrapeIntervalSeconds),
		row.scrapeIntervalSeconds,
	)
	const authType = yield* decodeStored(
		row,
		"auth_type",
		Schema.decodeUnknownEffect(ScrapeAuthType),
		row.authType,
	)
	const createdAt = yield* decodeStored(
		row,
		"created_at",
		Schema.decodeUnknownEffect(IsoDateTimeString),
		DateTime.formatIso(DateTime.makeUnsafe(row.createdAt)),
	)
	const updatedAt = yield* decodeStored(
		row,
		"updated_at",
		Schema.decodeUnknownEffect(IsoDateTimeString),
		DateTime.formatIso(DateTime.makeUnsafe(row.updatedAt)),
	)
	const lastScrapeAt =
		row.lastScrapeAt !== null
			? yield* decodeStored(
					row,
					"last_scrape_at",
					Schema.decodeUnknownEffect(IsoDateTimeString),
					DateTime.formatIso(DateTime.makeUnsafe(row.lastScrapeAt)),
				)
			: null
	return new ScrapeTargetResponse({
		id,
		name: row.name,
		serviceName: row.serviceName ?? null,
		url: row.url,
		targetType,
		organization: discoveryConfig?.organization ?? null,
		includeBranches: discoveryConfig?.includeBranches ?? [],
		excludeBranches: discoveryConfig?.excludeBranches ?? [],
		scrapeIntervalSeconds,
		labelsJson: row.labelsJson == null ? null : encodeJsonSync(row.labelsJson),
		authType,
		hasCredentials: row.authCredentialsCiphertext !== null,
		managedBy: row.managedBy ?? null,
		enabled: row.enabled,
		lastScrapeAt,
		lastScrapeError: row.lastScrapeError,
		createdAt,
		updatedAt,
	})
})

const MIN_SCRAPE_INTERVAL = 5
const MAX_SCRAPE_INTERVAL = 300

const RESERVED_LABEL_KEYS = new Set(["job", "instance"])
const RESERVED_LABEL_PREFIXES = ["maple_", "__"]

const isReservedLabelKey = (key: string): boolean => {
	if (RESERVED_LABEL_KEYS.has(key)) return true
	return Arr.some(RESERVED_LABEL_PREFIXES, (prefix) => Str.startsWith(prefix)(key))
}

const validateUrl = (url: string) => {
	const trimmed = Str.trim(url)
	// A URL read back from a response that hid its query values would save the marker as the value.
	if (urlHoldsRedaction(trimmed, SCRAPE_TARGET_REDACTED_VALUE)) {
		return Effect.fail(
			new ScrapeTargetValidationError({
				message: `The URL holds a hidden value (${SCRAPE_TARGET_REDACTED_VALUE}). Send the real URL, or leave url out of the update.`,
			}),
		)
	}
	return validateExternalUrl(trimmed).pipe(
		Effect.as(trimmed),
		Effect.mapError(
			(error) =>
				new ScrapeTargetValidationError({
					message: error.message,
				}),
		),
	)
}

/**
 * Scheme + host + port equality over parsed URLs (a string compare would miss
 * normalization and default ports). An unparseable side counts as a change:
 * failing closed keeps a stored credential from following an unknown origin.
 */
const isSameOrigin = (left: string, right: string): boolean => {
	const parse = Option.liftThrowable((value: string) => new URL(value))
	const a = parse(left)
	const b = parse(right)
	if (Option.isNone(a) || Option.isNone(b)) return false
	return (
		a.value.protocol === b.value.protocol &&
		a.value.hostname === b.value.hostname &&
		a.value.port === b.value.port
	)
}

/** Integration-owned rows are edited through the owning integration, not the generic API. */
const rejectManaged = (
	row: ScrapeTargetRow,
	options: ScrapeTargetMutationOptions | undefined,
	verb: string,
) =>
	options?.allowManaged !== true && row.managedBy !== null
		? Effect.fail(
				new ScrapeTargetValidationError({
					message: `This scrape target is managed by an integration (${row.managedBy}); ${verb} it through that integration instead`,
				}),
			)
		: Effect.void

const validateInterval = (seconds: number | undefined) => {
	if (seconds === undefined) return Effect.void
	if (!Number.isInteger(seconds) || seconds < MIN_SCRAPE_INTERVAL || seconds > MAX_SCRAPE_INTERVAL) {
		return Effect.fail(
			new ScrapeTargetValidationError({
				message: `Scrape interval must be an integer between ${MIN_SCRAPE_INTERVAL} and ${MAX_SCRAPE_INTERVAL} seconds`,
			}),
		)
	}
	return Effect.void
}

/**
 * Validate the request's JSON-text labels and return the decoded record for
 * the jsonb column write (null/undefined pass through unchanged).
 */
const validateLabelsJson = (labelsJson: string | null | undefined) => {
	if (labelsJson === undefined || labelsJson === null) return Effect.succeed(labelsJson)
	return Schema.decodeEffect(Schema.fromJsonString(ScrapeLabelsSchema))(labelsJson).pipe(
		Effect.mapError(
			() =>
				new ScrapeTargetValidationError({
					message: "labelsJson must be a JSON object with string values",
				}),
		),
		Effect.flatMap((decoded) => {
			const reserved = Arr.filter(Rec.keys(decoded), isReservedLabelKey)
			if (reserved.length > 0) {
				return Effect.fail(
					new ScrapeTargetValidationError({
						message: `Reserved label keys are not allowed: ${Arr.join(reserved, ", ")}`,
					}),
				)
			}
			return Effect.succeed(decoded)
		}),
	)
}

/**
 * Normalize + bound a branch glob list. Returns the cleaned patterns, or fails
 * if the list or an individual pattern exceeds the configured caps.
 */
const validateBranchPatterns = (
	patterns: ReadonlyArray<string> | undefined,
	field: "includeBranches" | "excludeBranches",
): Effect.Effect<string[], ScrapeTargetValidationError> => {
	const normalized = normalizeBranchPatterns(patterns)
	if (normalized.length > MAX_BRANCH_PATTERNS) {
		return Effect.fail(
			new ScrapeTargetValidationError({
				message: `${field} accepts at most ${MAX_BRANCH_PATTERNS} patterns`,
			}),
		)
	}
	const tooLong = Arr.findFirst(normalized, (pattern) => pattern.length > MAX_BRANCH_PATTERN_LENGTH)
	if (Option.isSome(tooLong)) {
		return Effect.fail(
			new ScrapeTargetValidationError({
				message: `${field} patterns must be at most ${MAX_BRANCH_PATTERN_LENGTH} characters`,
			}),
		)
	}
	return Effect.succeed(normalized)
}

/** Assemble the `discovery_config_json` value, omitting empty pattern lists. */
const buildDiscoveryConfig = (
	organization: string,
	includeBranches: ReadonlyArray<string>,
	excludeBranches: ReadonlyArray<string>,
): { organization: string; includeBranches?: string[]; excludeBranches?: string[] } => ({
	organization,
	...(includeBranches.length > 0 ? { includeBranches: [...includeBranches] } : undefined),
	...(excludeBranches.length > 0 ? { excludeBranches: [...excludeBranches] } : undefined),
})

export class ScrapeTargetsService extends Context.Service<ScrapeTargetsService, ScrapeTargetsServiceApi>()(
	"@maple/backend/services/ScrapeTargetsService",
	{
		make: Effect.gen(function* () {
			const database = yield* Database
			const { dbExecute, selectById, requireTarget } = makeScrapeTargetLookup(database)
			const env = yield* Env
			const discovery = yield* PlanetScaleDiscoveryCache
			const keyring = yield* loadScrapeTargetKeyring(env)

			const list = Effect.fn("ScrapeTargetsService.list")(function* (orgId: OrgId) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(ScrapeTargets)
							.select()
							.where(($) => [$.orgId.eq(orgId)])
							.orderBy(["createdAt", "desc"], ["id", "desc"]),
					),
				)

				return new ScrapeTargetsListResponse({
					targets: yield* Effect.forEach(rows, rowToResponse),
				})
			})

			const get = Effect.fn("ScrapeTargetsService.get")(function* (
				orgId: OrgId,
				targetId: ScrapeTargetId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.scrape_target.id": targetId })
				const row = yield* requireTarget(orgId, targetId)
				return yield* rowToResponse(row)
			})

			const create = Effect.fn("ScrapeTargetsService.create")(function* (
				orgId: OrgId,
				request: CreateScrapeTargetRequest,
				options?: ScrapeTargetMutationOptions,
			) {
				yield* Effect.annotateCurrentSpan({ orgId })
				const targetType = request.targetType ?? "prometheus"
				if (targetType === "supabase" || request.authType === "supabase_oauth") {
					return yield* new ScrapeTargetValidationError({ message: SUPABASE_MANAGED_ONLY })
				}

				let url: string
				let discoveryConfigJson: {
					organization: string
					includeBranches?: string[]
					excludeBranches?: string[]
				} | null = null
				let authType: ScrapeAuthType

				if (targetType === "planetscale") {
					if (request.url) {
						return yield* new ScrapeTargetValidationError({
							message:
								"PlanetScale targets derive their URL from the organization; do not provide a url",
						})
					}
					const organization =
						request.organization === undefined || request.organization === null
							? undefined
							: Str.trim(request.organization)
					if (!organization) {
						return yield* new ScrapeTargetValidationError({
							message: "organization is required for PlanetScale targets",
						})
					}
					if (
						request.authType !== undefined &&
						request.authType !== "token" &&
						request.authType !== "planetscale_oauth"
					) {
						return yield* new ScrapeTargetValidationError({
							message:
								'PlanetScale targets use auth type "token" (service token id + secret) or "planetscale_oauth" (managed by the PlanetScale integration)',
						})
					}
					const includeBranches = yield* validateBranchPatterns(
						request.includeBranches,
						"includeBranches",
					)
					const excludeBranches = yield* validateBranchPatterns(
						request.excludeBranches,
						"excludeBranches",
					)
					url = planetScaleDiscoveryUrl(organization)
					discoveryConfigJson = buildDiscoveryConfig(organization, includeBranches, excludeBranches)
					authType = request.authType ?? "token"
				} else {
					if (request.includeBranches !== undefined || request.excludeBranches !== undefined) {
						return yield* new ScrapeTargetValidationError({
							message: "includeBranches/excludeBranches are only valid for PlanetScale targets",
						})
					}
					if (request.authType === "planetscale_oauth") {
						return yield* new ScrapeTargetValidationError({
							message: 'Auth type "planetscale_oauth" is only valid for PlanetScale targets',
						})
					}
					if (!request.url) {
						return yield* new ScrapeTargetValidationError({ message: "url is required" })
					}
					url = yield* validateUrl(request.url)
					authType = (yield* validateAuthType(request.authType)) ?? "none"
				}

				yield* validateInterval(request.scrapeIntervalSeconds)
				const labels = yield* validateLabelsJson(request.labelsJson)

				const name = Str.trim(request.name)
				const serviceName = request.serviceName ?? null
				// Minted before sealing: the credentials are bound to the row id.
				const id = decodeTargetIdSync(randomUUID())

				interface EncryptedCredentialFields {
					authCredentialsCiphertext: string | null
					authCredentialsIv: string | null
					authCredentialsTag: string | null
				}
				let credentialFields: EncryptedCredentialFields = {
					authCredentialsCiphertext: null,
					authCredentialsIv: null,
					authCredentialsTag: null,
				}

				if (!isCredentialLessAuthType(authType)) {
					const credentials = yield* validateAuthCredentials(authType, request.authCredentials)
					const encrypted = yield* encryptScrapeTargetCredentials(
						keyring,
						{ orgId, id, url },
						credentials,
					)
					credentialFields = {
						authCredentialsCiphertext: encrypted.ciphertext,
						authCredentialsIv: encrypted.iv,
						authCredentialsTag: encrypted.tag,
					}
				}

				const now = yield* Clock.currentTimeMillis

				// The target and the source it sends as land together.
				const inserted = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							if (options?.allowManaged !== true) {
								// Counted under a per-org lock, so concurrent creates cannot both take the last slot.
								yield* db.execute(
									Orm.sql`select pg_advisory_xact_lock(hashtext(${orgId}), hashtext('scrape_targets'))`,
								)
								const existing = yield* db.run(
									PG.from(ScrapeTargets)
										.select(() => ({ count: PG.count() }))
										.where(($) => [$.orgId.eq(orgId), $.managedBy.isNull()]),
								)
								if (Number(existing[0]?.count ?? 0) >= MAX_SCRAPE_TARGETS_PER_ORG) {
									return yield* targetLimitReached()
								}
							}
							const sourceId = yield* createIntegrationSource(
								db,
								orgId,
								{ platform: "prometheus", name: integrationSourceName.prometheus({ name }) },
								now,
							)
							return yield* db.run(
								PG.insertInto(ScrapeTargets)
									.values({
										id,
										orgId,
										sourceId,
										name,
										serviceName,
										url,
										targetType,
										discoveryConfigJson,
										scrapeIntervalSeconds:
											request.scrapeIntervalSeconds ??
											(targetType === "planetscale" ? 30 : 15),
										labelsJson: labels ?? null,
										authType,
										...credentialFields,
										enabled: request.enabled !== false,
										createdAt: now,
										updatedAt: now,
									})
									.returning("id"),
							)
						}),
					),
				)
				if (inserted.length !== 1) {
					return yield* new ScrapeTargetPersistenceError({
						message: "Failed to create scrape target",
					})
				}
				const createdAt = decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(now)))
				const scrapeIntervalSeconds =
					request.scrapeIntervalSeconds ??
					decodeScrapeIntervalSecondsSync(targetType === "planetscale" ? 30 : 15)
				return new ScrapeTargetResponse({
					id,
					name,
					serviceName,
					url,
					targetType,
					organization: discoveryConfigJson?.organization ?? null,
					includeBranches: discoveryConfigJson?.includeBranches ?? [],
					excludeBranches: discoveryConfigJson?.excludeBranches ?? [],
					scrapeIntervalSeconds,
					labelsJson: labels == null ? null : encodeJsonSync(labels),
					authType,
					hasCredentials: credentialFields.authCredentialsCiphertext !== null,
					managedBy: null,
					enabled: request.enabled !== false,
					lastScrapeAt: null,
					lastScrapeError: null,
					createdAt,
					updatedAt: createdAt,
				})
			})

			const update = Effect.fn("ScrapeTargetsService.update")(function* (
				orgId: OrgId,
				targetId: ScrapeTargetId,
				request: UpdateScrapeTargetRequest,
				options?: ScrapeTargetMutationOptions,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.scrape_target.id": targetId })
				const existing = yield* requireTarget(orgId, targetId)
				yield* rejectManaged(existing, options, "edit")
				if (existing.targetType === "supabase" || request.authType === "supabase_oauth") {
					return yield* new ScrapeTargetValidationError({ message: SUPABASE_MANAGED_ONLY })
				}
				const isPlanetScale = existing.targetType === "planetscale"

				if (isPlanetScale && request.url !== undefined) {
					return yield* new ScrapeTargetValidationError({
						message:
							"PlanetScale targets derive their URL from the organization; update organization instead",
					})
				}
				if (
					isPlanetScale &&
					request.authType !== undefined &&
					request.authType !== "token" &&
					request.authType !== "planetscale_oauth"
				) {
					return yield* new ScrapeTargetValidationError({
						message:
							'PlanetScale targets use auth type "token" (service token id + secret) or "planetscale_oauth" (managed by the PlanetScale integration)',
					})
				}
				if (!isPlanetScale && request.authType === "planetscale_oauth") {
					return yield* new ScrapeTargetValidationError({
						message: 'Auth type "planetscale_oauth" is only valid for PlanetScale targets',
					})
				}
				if (!isPlanetScale && request.organization !== undefined && request.organization !== null) {
					return yield* new ScrapeTargetValidationError({
						message: "organization is only valid for PlanetScale targets",
					})
				}
				if (
					!isPlanetScale &&
					(request.includeBranches !== undefined || request.excludeBranches !== undefined)
				) {
					return yield* new ScrapeTargetValidationError({
						message: "includeBranches/excludeBranches are only valid for PlanetScale targets",
					})
				}

				if (request.url !== undefined && request.url !== null) {
					yield* validateUrl(request.url)
				}
				yield* validateInterval(request.scrapeIntervalSeconds)
				const labels = yield* validateLabelsJson(request.labelsJson)

				const now = yield* Clock.currentTimeMillis
				const updates: MutableScrapeTargetSet = {
					updatedAt: now,
				}

				// Track URL changes separately for the credential-origin check below.
				let nextUrl: string | null = null

				if (request.name !== undefined) updates.name = Str.trim(request.name)
				if (request.url !== undefined && request.url !== null) {
					nextUrl = Str.trim(request.url)
					updates.url = nextUrl
				}

				if (
					isPlanetScale &&
					(request.organization !== undefined ||
						request.includeBranches !== undefined ||
						request.excludeBranches !== undefined)
				) {
					const existingConfig = yield* decodeStored(
						existing,
						"discovery_config",
						Schema.decodeUnknownEffect(DiscoveryConfigSchema),
						existing.discoveryConfigJson,
					)
					const organization =
						request.organization === undefined
							? existingConfig?.organization
							: request.organization === null
								? undefined
								: Str.trim(request.organization)
					if (!organization) {
						return yield* new ScrapeTargetValidationError({
							message: "organization is required for PlanetScale targets",
						})
					}
					// Provided lists replace (empty array clears); omitted lists are preserved.
					const includeBranches =
						request.includeBranches !== undefined
							? yield* validateBranchPatterns(request.includeBranches, "includeBranches")
							: (existingConfig?.includeBranches ?? [])
					const excludeBranches =
						request.excludeBranches !== undefined
							? yield* validateBranchPatterns(request.excludeBranches, "excludeBranches")
							: (existingConfig?.excludeBranches ?? [])
					nextUrl = planetScaleDiscoveryUrl(organization)
					updates.url = nextUrl
					updates.discoveryConfigJson = buildDiscoveryConfig(
						organization,
						includeBranches,
						excludeBranches,
					)
				}
				if (request.scrapeIntervalSeconds !== undefined) {
					updates.scrapeIntervalSeconds = request.scrapeIntervalSeconds
				}
				if (request.labelsJson !== undefined) updates.labelsJson = labels ?? null
				if (request.enabled !== undefined) updates.enabled = request.enabled
				if (request.serviceName !== undefined) updates.serviceName = request.serviceName

				if (request.authType !== undefined) {
					const newAuthType = yield* validateAuthType(request.authType)
					updates.authType = newAuthType

					if (newAuthType !== undefined && isCredentialLessAuthType(newAuthType)) {
						updates.authCredentialsCiphertext = null
						updates.authCredentialsIv = null
						updates.authCredentialsTag = null
					} else if (
						newAuthType !== undefined &&
						(newAuthType !== existing.authType || request.authCredentials)
					) {
						const credentials = yield* validateAuthCredentials(
							newAuthType,
							request.authCredentials,
						)
						const encrypted = yield* encryptScrapeTargetCredentials(
							keyring,
							{ orgId: existing.orgId, id: existing.id, url: nextUrl ?? existing.url },
							credentials,
						)
						updates.authCredentialsCiphertext = encrypted.ciphertext
						updates.authCredentialsIv = encrypted.iv
						updates.authCredentialsTag = encrypted.tag
					}
				} else if (request.authCredentials) {
					const currentAuthType = existing.authType
					if (isCredentialLessAuthType(currentAuthType))
						return yield* new ScrapeTargetValidationError({
							message: `Auth type "${currentAuthType}" takes no credentials; set authType to bearer, basic or token with them`,
						})
					else {
						const credentials = yield* validateAuthCredentials(
							currentAuthType,
							request.authCredentials,
						)
						const encrypted = yield* encryptScrapeTargetCredentials(
							keyring,
							{ orgId: existing.orgId, id: existing.id, url: nextUrl ?? existing.url },
							credentials,
						)
						updates.authCredentialsCiphertext = encrypted.ciphertext
						updates.authCredentialsIv = encrypted.iv
						updates.authCredentialsTag = encrypted.tag
					}
				}

				// A stored credential is bound to the origin it was issued for. Carrying
				// it across a scheme/host/port change would hand the secret to whoever
				// controls the new host on the very next scrape or probe.
				const credentialsRewritten = "authCredentialsCiphertext" in updates
				if (
					nextUrl !== null &&
					existing.authCredentialsCiphertext !== null &&
					!credentialsRewritten &&
					!isSameOrigin(existing.url, nextUrl)
				) {
					return yield* new ScrapeTargetValidationError({
						message:
							"Changing a scrape target's scheme, host, or port requires re-supplying authCredentials — stored credentials are never carried to a new origin",
					})
				}

				yield* dbExecute((db) =>
					db.run(
						PG.update(ScrapeTargets)
							.set(updates)
							.where(($) => [$.orgId.eq(orgId), $.id.eq(targetId)]),
					),
				)

				const row = yield* selectById(orgId, targetId)
				if (Option.isNone(row)) {
					return yield* new ScrapeTargetPersistenceError({
						message: "Failed to load updated scrape target",
					})
				}

				// Org or credential changes must take effect on the next scrape, not
				// after the discovery TTL elapses.
				if (isPlanetScale) yield* discovery.invalidate(targetId)

				return yield* rowToResponse(row.value)
			})

			/**
			 * The delete itself, past the managed-ownership question.
			 *
			 * Split out so `deleteManaged` can expose a channel without
			 * `ScrapeTargetValidationError` in it: that error comes only from
			 * `rejectManaged`, so a caller that never runs the guard cannot receive
			 * it, and shouldn't have to say what it would do if it did.
			 */
			const removeRow = Effect.fn("ScrapeTargetsService.deleteRow")(function* (
				orgId: OrgId,
				targetId: ScrapeTargetId,
			) {
				// A target's own Prometheus source goes with it; a managed target's PlanetScale
				// source belongs to the connection and stays.
				const rows = yield* dbExecute((db) =>
					db.transaction(
						Effect.gen(function* () {
							const deleted = yield* db.run(
								PG.deleteFrom(ScrapeTargets)
									.where(($) => [$.orgId.eq(orgId), $.id.eq(targetId)])
									.returning("id", "sourceId"),
							)
							yield* deleteSourcesOf(db, orgId, deleted, "prometheus")
							return deleted
						}),
					),
				)

				const deleted = Option.fromNullishOr(rows[0])
				if (Option.isNone(deleted)) {
					return yield* new ScrapeTargetNotFoundError({
						targetId,
						message: "Scrape target not found",
					})
				}

				yield* discovery.invalidate(targetId)

				return new ScrapeTargetDeleteResponse({
					id: decodeTargetIdSync(deleted.value.id),
				})
			})

			const remove = Effect.fn("ScrapeTargetsService.delete")(function* (
				orgId: OrgId,
				targetId: ScrapeTargetId,
				options?: ScrapeTargetMutationOptions,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.scrape_target.id": targetId })
				const target = yield* requireTarget(orgId, targetId)
				yield* rejectManaged(target, options, "remove")
				return yield* removeRow(orgId, targetId)
			})

			const removeManaged = Effect.fn("ScrapeTargetsService.deleteManaged")(function* (
				orgId: OrgId,
				targetId: ScrapeTargetId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.scrape_target.id": targetId })
				return yield* removeRow(orgId, targetId)
			})

			const listChecks = Effect.fn("ScrapeTargetsService.listChecks")(function* (
				orgId: OrgId,
				targetId: ScrapeTargetId,
				query: {
					readonly startTime?: number
					readonly endTime?: number
					readonly limit?: number
					readonly offset?: number
				},
			) {
				yield* requireTarget(orgId, targetId)
				const limit = Num.ReducerMin.combine(Num.ReducerMax.combine(query.limit ?? 50, 1), 500)
				const offset = Num.ReducerMax.combine(Math.trunc(query.offset ?? 0), 0)
				return yield* dbExecute((db) =>
					db.run(
						PG.from(ScrapeTargetChecks)
							.select()
							.where(($) => [
								$.targetId.eq(targetId),
								$.orgId.eq(orgId),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(query.startTime), (startTime) =>
										$.checkedAt.gte(startTime),
									),
								),
								Option.getOrUndefined(
									Option.map(Option.fromUndefinedOr(query.endTime), (endTime) =>
										$.checkedAt.lte(endTime),
									),
								),
							])
							.orderBy(["checkedAt", "desc"], ["id", "desc"])
							.limit(limit)
							.offset(offset),
					),
				)
			})

			return {
				list,
				get,
				create,
				update,
				delete: remove,
				deleteManaged: removeManaged,
				listChecks,
			} satisfies ScrapeTargetsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(PlanetScaleDiscoveryCache.layer))
}
