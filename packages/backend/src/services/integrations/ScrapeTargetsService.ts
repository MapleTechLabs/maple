// BOUNDARY-FILE: This module owns unparsed external values and narrows them before domain use.
import { trunc } from "@maple/math"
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
	ScrapeTargetProbeResponse,
	ScrapeTargetResponse,
	ScrapeTargetStoredConfigInvalidError,
	ScrapeTargetsListResponse,
	ScrapeTargetType,
	ScrapeTargetUpstreamError,
	ScrapeTargetValidationError,
	type CreateScrapeTargetRequest,
	type ScrapeResultReport,
	type UpdateScrapeTargetRequest,
} from "@maple/domain/http"
import { urlHoldsRedaction } from "@maple/domain/url-redaction"
import * as Orm from "@maple-dev/effect-orm/database"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	PlanetscaleConnections,
	ScrapeTargetChecks,
	ScrapeTargets,
	Sources,
	type ScrapeTargetCheckRow,
	type ScrapeTargetRow,
} from "@maple/db/tables"
import {
	Number as Num,
	DateTime,
	Array as Arr,
	Cause,
	Clock,
	Context,
	Effect,
	Exit,
	Layer,
	Option,
	Schema,
	Record as Rec,
	String as Str,
} from "effect"
import { HttpClient, HttpClientRequest } from "effect/http"
import { sealSecret, secretKeyringFromEnv, type SecretKeyring } from "@maple/backend/platform/SecretBox"
import {
	scrapeTargetCredentialsSlot,
	type ScrapeTargetCredentialsRef,
} from "@maple/backend/platform/secret-slots"
import { forkRequestScoped } from "@maple/backend/platform/fork-request-scoped"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { msToSqlTimestamp } from "@maple/backend/platform/time"
import { Env } from "@maple/backend/platform/Env"
import {
	BasicCredentialsSchema,
	BearerCredentialsSchema,
	buildScrapeAuthHeaders,
	TokenCredentialsSchema,
} from "@maple/backend/services/auth/scrape-auth"
import { describeHttpClientError, guard, readTextPrefix, validateExternalUrl } from "@maple/safe-fetch"
import { countSamples, parsePrometheusText } from "@maple/prometheus-otlp"
import { DiscoveryConfigSchema } from "./planetscale/discovery-config"
import { PlanetScaleDiscoveryService, planetScaleDiscoveryUrl } from "./PlanetScaleDiscoveryService"
import {
	PlanetScaleOAuthService,
	planetScaleBearerHeader,
	type PlanetScaleAccessTokenError,
} from "@maple/backend/services/auth/PlanetScaleOAuthService"
import {
	SupabaseOAuthService,
	type SupabaseAccessTokenError,
} from "@maple/backend/services/auth/SupabaseOAuthService"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import {
	deleteSourcesOf,
	createIntegrationSource,
	integrationSourceName,
	type PollOutcome,
	pollReportDue,
	reportPoll,
} from "@maple/backend/services/integrations/integration-sources"
import type { MapleDb } from "@maple/db/client"
import { scrapeResource } from "./integration-inventory"
import type { SourceId } from "@maple/primitives"

type ScrapeTargetSet = PG.UpdateSetOf<typeof ScrapeTargets>
type MutableScrapeTargetSet = { -readonly [K in keyof ScrapeTargetSet]: ScrapeTargetSet[K] }

/** One scrape attempt as reported by the scraper loop or a manual probe: what the row converges on. */
export type ScrapeResult = Pick<ScrapeResultReport, "targetId" | "scrapedAt" | "error" | "subTargetKey">

/**
 * Row state one target converges on after applying its results in order.
 * `lastScrapeAt` is null when no result succeeded, leaving the stored value untouched.
 */
export interface ScrapeTargetSummary {
	readonly lastScrapeAt: number | null
	readonly lastScrapeError: string | null
	readonly updatedAt: number
	/** Newest `scrapedAt`, the furthest the write may advance the row to. */
	readonly reportedAt: number
}

const applyScrapeResult = (
	previous: ScrapeTargetSummary | undefined,
	result: ScrapeResult,
): ScrapeTargetSummary => {
	// Discovered sub-targets roll up: any branch failure surfaces branch-prefixed.
	// Per-branch health stays visible in check history via the per-branch `instance`.
	const error =
		result.error !== null && result.subTargetKey
			? `[branch:${result.subTargetKey}] ${result.error}`
			: result.error
	const scrapedAt = result.scrapedAt
	return {
		// Failure keeps lastScrapeAt at the last good scrape so data gaps stay visible.
		lastScrapeAt: error === null ? scrapedAt : (previous?.lastScrapeAt ?? null),
		lastScrapeError: error,
		updatedAt: scrapedAt,
		reportedAt:
			previous !== undefined && previous.reportedAt > scrapedAt ? previous.reportedAt : scrapedAt,
	}
}

/**
 * Folds a report into the row state per target that one UPDATE per result, in
 * order, would have left behind. Only that final state was ever durable, so the
 * old per-result writes cost ~95k UPDATEs a day to persist ~8k outcomes.
 */
export const summarizeScrapeResults = (
	results: ReadonlyArray<ScrapeResult>,
): ReadonlyMap<ScrapeTargetId, ScrapeTargetSummary> =>
	new Map(
		Arr.map(
			Rec.values(Arr.groupBy(results, (result) => result.targetId)),
			(group) =>
				[
					Arr.headNonEmpty(group).targetId,
					Arr.reduce(
						Arr.tailNonEmpty(group),
						applyScrapeResult(undefined, Arr.headNonEmpty(group)),
						applyScrapeResult,
					),
				] as const,
		),
	)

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
	readonly listAllEnabled: (
		interval?: ScrapeIntervalSeconds,
	) => Effect.Effect<ReadonlyArray<EnabledScrapeTarget>, ScrapeTargetPersistenceError>
	/**
	 * The request headers a target's stored credential decrypts to (an
	 * `Authorization` entry, or `{}` for `none`). For managed PlanetScale rows
	 * this resolves the org's OAuth grant instead — that header authenticates
	 * the http_sd DISCOVERY call only, so the scraper's target list never asks
	 * for it (branch scrapes carry a signed URL).
	 */
	readonly authHeaders: (
		row: ScrapeTargetCredentials,
	) => Effect.Effect<
		Record<string, string>,
		ScrapeTargetEncryptionError | PlanetScaleAccessTokenError | SupabaseAccessTokenError
	>
	readonly recordScrapeResults: (
		results: ReadonlyArray<{
			readonly targetId: ScrapeTargetId
			readonly scrapedAt: number
			readonly error: string | null
			readonly subTargetKey?: string | null
			readonly durationMs?: number
			readonly samplesScraped?: number
			readonly samplesPostMetricRelabeling?: number
		}>,
		options?: {
			/**
			 * Persist a `scrape_target_checks` row per result (default). Manual
			 * probes opt out so check history only reflects scheduled scrapes.
			 */
			readonly recordChecks?: boolean
		},
	) => Effect.Effect<void, ScrapeTargetPersistenceError>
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
	readonly probe: (
		orgId: OrgId,
		targetId: ScrapeTargetId,
	) => Effect.Effect<
		ScrapeTargetProbeResponse,
		| ScrapeTargetNotFoundError
		| ScrapeTargetPersistenceError
		| ScrapeTargetEncryptionError
		| PlanetScaleAccessTokenError
		| SupabaseAccessTokenError
	>
}

/** A probe parses at most this much of a target's body; the scraper itself reads up to 32 MiB. */
const PROBE_MAX_BODY_BYTES = Num.multiply(Num.multiply(4, 1024), 1024)

const toPersistenceError = makePersistenceErrorMapper(
	ScrapeTargetPersistenceError,
	"Scrape target persistence failed",
)

const toEncryptionError = (message: string) => new ScrapeTargetEncryptionError({ message })

const decodeTargetIdSync = Schema.decodeUnknownSync(ScrapeTargetId)
const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(IsoDateTimeString)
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

/** Seals credentials for the scrape target row that `ref` names. */
const encryptCredentials = (keyring: SecretKeyring, ref: ScrapeTargetCredentialsRef, plaintext: string) =>
	sealSecret(keyring, scrapeTargetCredentialsSlot, ref, plaintext, () =>
		toEncryptionError("Failed to encrypt credentials"),
	)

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

const validateAuthCredentials = (authType: string, authCredentials: string | null | undefined) => {
	if (isCredentialLessAuthType(authType)) return Effect.void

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
		Effect.asVoid,
	)
}

/** A row the scraper lists, its labels as stored. */
export type EnabledScrapeTarget = Omit<ScrapeTargetRow, "labelsJson"> & { readonly labelsJson: unknown }

/** What resolving a target's credential reads: everything but its labels. */
type ScrapeTargetCredentials = Omit<ScrapeTargetRow, "labelsJson">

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
			const dbExecute = makeDbExecute(database, "ScrapeTargetsService", toPersistenceError)
			const env = yield* Env
			const discovery = yield* PlanetScaleDiscoveryService
			const psOAuth = yield* PlanetScaleOAuthService
			const supabaseOAuth = yield* SupabaseOAuthService
			// Scoped per hop, so an unread body (non-2xx, PlanetScale) is cancelled on exit.
			const httpClient = yield* HttpClient.HttpClient
			const probeClient = guard(HttpClient.withScope(httpClient), { strictRedirects: true })
			const keyring = yield* secretKeyringFromEnv(env, toEncryptionError)

			const selectById = Effect.fn("ScrapeTargetsService.selectById")(function* (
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

			const requireTarget = Effect.fn("ScrapeTargetsService.requireTarget")(function* (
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

			// Managed PlanetScale and Supabase targets store no credentials: the org's OAuth grant
			// is resolved (and refreshed) at scrape time. Everything else decrypts the
			// row's stored credentials.
			const authHeadersForRow = Effect.fn("ScrapeTargetsService.authHeadersForRow")(function* (
				row: ScrapeTargetCredentials,
			) {
				if (row.authType === "planetscale_oauth") {
					const { accessToken } = yield* psOAuth.getValidAccessToken(row.orgId)
					return { Authorization: planetScaleBearerHeader(accessToken) }
				}
				if (row.authType === "supabase_oauth") {
					const { accessToken } = yield* supabaseOAuth.getValidAccessToken(row.orgId)
					return { Authorization: `Bearer ${accessToken}` }
				}
				return yield* buildScrapeAuthHeaders(row, keyring)
			})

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
					yield* validateAuthCredentials(authType, request.authCredentials)
					const encrypted = yield* encryptCredentials(
						keyring,
						{ orgId, id, url },
						request.authCredentials!,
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
				const created = new ScrapeTargetResponse({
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

				// Fire the first scrape in the background so target creation returns
				// promptly, but never swallow its failure silently: a probe that fails
				// before it can record a result (e.g. a revoked/not-connected OAuth
				// grant) would otherwise leave the fresh target
				// looking healthy with no log and no lastScrapeError row.
				// Scoped, not detached: the probe records its result through the
				// request's Postgres socket, which is released when the request ends.
				yield* forkRequestScoped(
					probe(orgId, id).pipe(
						Effect.catchCause((cause) =>
							Effect.logWarning("Initial scrape probe failed").pipe(
								Effect.annotateLogs({
									orgId,
									scrapeTargetId: id,
									error: summarizeCause(cause),
								}),
							),
						),
					),
				)

				return created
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
					} else if (newAuthType !== existing.authType || request.authCredentials) {
						yield* validateAuthCredentials(newAuthType!, request.authCredentials)
						const encrypted = yield* encryptCredentials(
							keyring,
							{ orgId: existing.orgId, id: existing.id, url: nextUrl ?? existing.url },
							request.authCredentials!,
						)
						updates.authCredentialsCiphertext = encrypted.ciphertext
						updates.authCredentialsIv = encrypted.iv
						updates.authCredentialsTag = encrypted.tag
					}
				} else if (request.authCredentials) {
					const currentAuthType = existing.authType
					if (!isCredentialLessAuthType(currentAuthType)) {
						yield* validateAuthCredentials(currentAuthType, request.authCredentials)
						const encrypted = yield* encryptCredentials(
							keyring,
							{ orgId: existing.orgId, id: existing.id, url: nextUrl ?? existing.url },
							request.authCredentials,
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

			const listAllEnabled = Effect.fn("ScrapeTargetsService.listAllEnabled")(function* (
				interval?: ScrapeIntervalSeconds,
			) {
				const now = yield* Clock.currentTimeMillis
				const [rows, metricsOff, paused] = yield* dbExecute((db) =>
					Effect.all(
						[
							db.run(
								PG.from(ScrapeTargets)
									// Labels as stored: the scraper reads a malformed document as no labels
									// rather than failing every org's target list.
									.select(($) => ({ ...$, labelsJson: PG.undecoded($.labelsJson) }))
									.where(($) => [
										$.enabled.eq(true),
										interval === undefined
											? undefined
											: $.scrapeIntervalSeconds.eq(interval),
									]),
							),
							// PlanetScale targets whose connection has metrics switched off. Few, so read whole.
							db.run(
								PG.from(PlanetscaleConnections)
									.select("scrapeTargetId")
									.where(($) => [$.metricsEnabled.eq(false), $.scrapeTargetId.isNotNull()]),
							),
							// A paused source is not scraped. Paused sources are few, so they are read whole.
							db.run(
								PG.from(Sources)
									.select("id")
									.where(($) => [
										$.kind.eq("integration"),
										$.pausedAt.isNotNull(),
										PG.or($.pausedUntil.isNull(), $.pausedUntil.gt(now)),
									]),
							),
						],
						{ concurrency: "unbounded" },
					),
				)
				const pausedIds = new Set(Arr.map(paused, (source) => source.id))
				const switchedOff = new Set(Arr.map(metricsOff, (connection) => connection.scrapeTargetId))
				return Arr.filter(
					rows,
					(row) =>
						!switchedOff.has(row.id) && (row.sourceId === null || !pausedIds.has(row.sourceId)),
				)
			})

			/**
			 * Reports a batch onto each target's source with the error the target itself stores, named
			 * when the source has several targets; failing or behind targets count as unhealthy.
			 */
			const reportSources = Effect.fnUntraced(function* (
				db: MapleDb,
				batchTargets: ReadonlyArray<{
					readonly id: ScrapeTargetId
					readonly sourceId: SourceId | null
				}>,
			) {
				const [first, ...rest] = Arr.dedupe(
					Arr.flatMap(batchTargets, (target) =>
						target.sourceId === null ? [] : [target.sourceId],
					),
				)
				if (first === undefined) return
				const siblings = yield* db.run(
					PG.from(ScrapeTargets)
						.select(
							"id",
							"name",
							"url",
							"serviceName",
							"managedBy",
							"sourceId",
							"scrapeIntervalSeconds",
							"lastScrapeAt",
							"lastScrapeError",
						)
						.where(($) => [$.sourceId.in_(first, ...rest), $.enabled.eq(true)]),
				)
				// Results arrive every few seconds; a source is only written when its state moves.
				const sources = yield* db.run(
					PG.from(Sources)
						.select("id", "lastPollAt", "lastPollError", "disconnectedAt")
						.where(($) => [$.id.in_(first, ...rest)]),
				)
				const current = new Map(Arr.map(sources, (source) => [source.id, source]))
				const now = yield* Clock.currentTimeMillis
				// A PlanetScale connection's targets leave its source to the connection's own poller.
				const managed = new Set(
					Arr.flatMap(siblings, (target) =>
						target.managedBy === null || target.sourceId === null ? [] : [target.sourceId],
					),
				)
				// A source whose targets are all switched off reads paused; a probe of one reports nothing.
				const scraped = new Set(Arr.map(siblings, (target) => target.sourceId))
				yield* Effect.forEach(
					Arr.filter(
						[first, ...rest],
						(sourceId) => !managed.has(sourceId) && scraped.has(sourceId),
					),
					(sourceId) => {
						// Each target's stored state after this batch, so a sibling's earlier failure still counts.
						const targets = Arr.filter(siblings, (target) => target.sourceId === sourceId)
						const several = targets.length >= 2
						const resources = several
							? {
									total: targets.length,
									unhealthy: Arr.filter(targets, (target) => {
										const { status } = scrapeResource(target, now, "scrape target")
										return status === "failing" || status === "stale"
									}).length,
								}
							: undefined
						const failing = Option.getOrUndefined(
							Arr.findFirst(targets, (target) => target.lastScrapeError !== null),
						)
						const outcome: PollOutcome =
							failing === undefined || failing.lastScrapeError === null
								? { _tag: "Ok", resources }
								: {
										_tag: "Failed",
										error: several
											? `${failing.name}: ${failing.lastScrapeError}`
											: failing.lastScrapeError,
										resources,
									}
						const state = current.get(sourceId)
						return state === undefined || !pollReportDue(state, outcome, now)
							? Effect.void
							: reportPoll(db, sourceId, outcome, now)
					},
					{ discard: true },
				)
			})

			const recordScrapeResults = Effect.fn("ScrapeTargetsService.recordScrapeResults")(function* (
				results: ReadonlyArray<{
					readonly targetId: ScrapeTargetId
					readonly scrapedAt: number
					readonly error: string | null
					readonly subTargetKey?: string | null
					readonly durationMs?: number
					readonly samplesScraped?: number
					readonly samplesPostMetricRelabeling?: number
				}>,
				options?: { readonly recordChecks?: boolean },
			) {
				if (results.length === 0) return

				const summaryByTarget = summarizeScrapeResults(results)

				const recordChecks = options?.recordChecks !== false

				// One `execute` — one span — for the whole report. Outside a transaction
				// each statement checks out its own pooled client, and a transaction is
				// deliberately not used: these are independent per-target writes that
				// were never atomic, and wrapping them would add lock scope for no benefit.
				yield* database
					.execute((db) =>
						Effect.gen(function* () {
							const values = Orm.sql.join(
								Arr.map([...summaryByTarget], ([targetId, summary]) => {
									const scrapeAt =
										summary.lastScrapeAt === null
											? null
											: msToSqlTimestamp(summary.lastScrapeAt)
									return Orm.sql`(${targetId}::text, ${scrapeAt}::timestamptz, ${scrapeAt !== null}::boolean, ${summary.lastScrapeError}::text, ${msToSqlTimestamp(summary.updatedAt)}::timestamptz, ${msToSqlTimestamp(summary.reportedAt)}::timestamptz)`
								}),
								Orm.sql`, `,
							)
							// One UPDATE for the report, skipping rows something newer already wrote
							// (the scraper loop and create()'s probe both report). Compares `updated_at`:
							// a failing batch never moves `last_scrape_at`. Equal timestamps still apply.
							yield* db.execute(Orm.sql`
								UPDATE scrape_targets AS t SET
									last_scrape_at = CASE WHEN v.set_scrape_at THEN v.last_scrape_at ELSE t.last_scrape_at END,
									last_scrape_error = v.last_scrape_error,
									updated_at = v.updated_at
								FROM (VALUES ${values}) AS v(id, last_scrape_at, set_scrape_at, last_scrape_error, updated_at, reported_at)
								WHERE t.id = v.id AND t.updated_at <= v.reported_at`)

							const [firstTargetId, ...restTargetIds] = [...summaryByTarget.keys()]
							if (firstTargetId === undefined) return
							const targetRows = yield* db.run(
								PG.from(ScrapeTargets)
									.select("id", "orgId", "sourceId")
									.where(($) => [$.id.in_(firstTargetId, ...restTargetIds)]),
							)
							// Best effort: a failed health report must not fail the scrape report.
							yield* reportSources(db, targetRows).pipe(
								Effect.catch((error) =>
									Effect.logWarning("scrape source health report failed").pipe(
										Effect.annotateLogs({ error: error.message }),
									),
								),
							)

							if (!recordChecks) return

							// Durable check history: one row per scheduled scrape attempt.
							// Results for deleted targets are skipped (the FK would reject
							// them anyway).
							const orgIdByTarget = new Map(Arr.map(targetRows, (row) => [row.id, row.orgId]))

							const checkRows = Arr.flatMap(results, (result) => {
								const orgId = orgIdByTarget.get(result.targetId)
								if (orgId === undefined) return []
								return [
									{
										targetId: result.targetId,
										orgId,
										subTargetKey: result.subTargetKey ?? "",
										checkedAt: result.scrapedAt,
										error: result.error,
										durationMs: result.durationMs ?? null,
										samplesScraped: result.samplesScraped ?? null,
										samplesPostRelabel: result.samplesPostMetricRelabeling ?? null,
									},
								]
							})

							if (checkRows.length > 0) {
								yield* db.run(PG.insertInto(ScrapeTargetChecks).values(checkRows))
							}
						}),
					)
					.pipe(Effect.mapError(toPersistenceError))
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
				const offset = Num.ReducerMax.combine(trunc(query.offset ?? 0), 0)
				return yield* dbExecute((db) =>
					db.run(
						PG.from(ScrapeTargetChecks)
							.select()
							.where(($) => [
								$.targetId.eq(targetId),
								$.orgId.eq(orgId),
								query.startTime !== undefined ? $.checkedAt.gte(query.startTime) : undefined,
								query.endTime !== undefined ? $.checkedAt.lte(query.endTime) : undefined,
							])
							.orderBy(["checkedAt", "desc"], ["id", "desc"])
							.limit(limit)
							.offset(offset),
					),
				)
			})

			const probe = Effect.fn("ScrapeTargetsService.probe")(function* (
				orgId: OrgId,
				targetId: ScrapeTargetId,
			) {
				yield* Effect.annotateCurrentSpan({ orgId, "maple.scrape_target.id": targetId })
				const row = yield* requireTarget(orgId, targetId)
				const headers = yield* authHeadersForRow(row)

				const now = yield* Clock.currentTimeMillis
				// `guard` supplies SSRF protection + redirect re-validation; the 10s
				// timeout interrupts (and aborts) the request and lands as a failure in
				// the captured Exit (→ success: false).
				const requestExit = yield* probeClient
					.execute(HttpClientRequest.get(row.url, { headers }))
					.pipe(
						Effect.catchTags({
							"@maple/safe-fetch/UrlValidationError": (cause) =>
								Effect.fail(new ScrapeTargetUpstreamError({ message: cause.message })),
							HttpClientError: (cause) =>
								Effect.fail(
									new ScrapeTargetUpstreamError({
										message: describeHttpClientError(cause),
									}),
								),
						}),
						Effect.flatMap((response) => {
							if (response.status < 200 || response.status >= 300) {
								return Effect.fail(
									new ScrapeTargetUpstreamError({
										message: `HTTP ${response.status}`,
										status: response.status,
									}),
								)
							}
							// A PlanetScale row's url is its discovery endpoint (JSON); anything else
							// must parse the way the scraper will, so an HTML 200 doesn't pass.
							if (row.targetType === "planetscale") return Effect.void
							return readTextPrefix(response, PROBE_MAX_BODY_BYTES).pipe(
								Effect.mapBoth({
									onFailure: () =>
										new ScrapeTargetUpstreamError({
											message: "Failed to read response body",
										}),
									// A cut body ends mid-line; judge the complete lines before it.
									onSuccess: ({ text, truncated }) =>
										truncated
											? Str.slice(
													0,
													Option.match(Str.lastIndexOf("\n")(text), {
														onNone: () => 0,
														onSome: (i) => Num.increment(i),
													}),
												)(text)
											: text,
								}),
								Effect.flatMap((body) =>
									countSamples(parsePrometheusText(body).families) > 0
										? Effect.void
										: Effect.fail(
												new ScrapeTargetUpstreamError({
													message: "Response contained no Prometheus metrics",
												}),
											),
								),
							)
						}),
						Effect.timeoutOrElse({
							duration: 10_000,
							orElse: () =>
								Effect.fail(new ScrapeTargetUpstreamError({ message: "Connection failed" })),
						}),
						Effect.scoped,
						Effect.exit,
					)
				const requestError = Exit.isFailure(requestExit)
					? Option.match(Cause.findErrorOption(requestExit.cause), {
							onNone: () => "Connection failed",
							onSome: (error) => error.message,
						})
					: null

				// Manual probes update lastScrapeAt/lastScrapeError but must not
				// fabricate scheduled-check history rows.
				yield* recordScrapeResults(
					[
						{
							targetId,
							scrapedAt: now,
							error: requestError,
						},
					],
					{ recordChecks: false },
				)

				const updatedRows = yield* dbExecute((db) =>
					db.run(
						PG.from(ScrapeTargets)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.id.eq(targetId)])
							.limit(1),
					),
				)

				const updated = Option.fromNullishOr(updatedRows[0])
				if (Option.isNone(updated)) {
					return yield* new ScrapeTargetPersistenceError({
						message: "Failed to load probed scrape target",
					})
				}

				return new ScrapeTargetProbeResponse({
					success: Exit.isSuccess(requestExit),
					lastScrapeAt:
						updated.value.lastScrapeAt !== null
							? decodeIsoDateTimeStringSync(
									DateTime.formatIso(DateTime.makeUnsafe(updated.value.lastScrapeAt)),
								)
							: null,
					lastScrapeError: updated.value.lastScrapeError ?? null,
				})
			})

			return {
				list,
				get,
				create,
				update,
				delete: remove,
				deleteManaged: removeManaged,
				listAllEnabled,
				authHeaders: authHeadersForRow,
				recordScrapeResults,
				listChecks,
				probe,
			} satisfies ScrapeTargetsServiceApi
		}),
	},
) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				PlanetScaleOAuthService.layer,
				PlanetScaleDiscoveryService.layer,
				SupabaseOAuthService.layer,
			),
		),
	)
}
