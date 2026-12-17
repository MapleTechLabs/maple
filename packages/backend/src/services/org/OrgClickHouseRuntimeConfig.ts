// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
// BOUNDARY: This module intentionally carries opaque values; callers decode them before domain use.
import {
	OrgClickHouseSettingsEncryptionError,
	OrgClickHouseSettingsPersistenceError,
	OrgClickHouseSettingsStoredConfigInvalidError,
	OrgClickHouseSettingsValidationError,
	type OrgId,
} from "@maple/domain/http"
import { EdgeCacheService, sharedAcrossPartitions } from "@maple/cache"
import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgClickHouseSettings, type OrgClickHouseSettingsRow } from "@maple/db/tables"
import {
	Array as Arr,
	Clock,
	Context,
	Effect,
	Layer,
	Number as Num,
	Option,
	Redacted,
	Schema,
	String as Str,
} from "effect"
import type { EncryptedValue } from "@maple/backend/platform/Crypto"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { Env } from "@maple/backend/platform/Env"
import { openSecret, secretKeyringFromEnv, type SecretKeyring } from "@maple/backend/platform/SecretBox"
import {
	clickHouseAccessSecretSlot,
	clickHousePasswordSlot,
	type ClickHousePasswordRef,
} from "@maple/backend/platform/secret-slots"
import { forkRequestScoped } from "@maple/backend/platform/fork-request-scoped"
import { parseExternalUrl } from "@maple/safe-fetch"

/**
 * Resolved per-org backend config, returned to the runtime SQL layer.
 * Default Maple-managed rows have no settings row and return `Option.none()`.
 */
export type RuntimeBackendConfig = {
	readonly backend: "clickhouse"
	readonly url: string
	readonly user: string
	readonly password: string
	readonly database: string
	readonly accessClientId?: string
	readonly accessClientSecret?: string
}

/** The columns `resolveRuntimeConfig` actually caches; see `selectCachedRow`. */
type CachedSettingsRow = Pick<
	OrgClickHouseSettingsRow,
	| "schemaVersion"
	| "syncStatus"
	| "chUrl"
	| "chUser"
	| "chDatabase"
	| "chPasswordCiphertext"
	| "chPasswordIv"
	| "chPasswordTag"
	| "accessClientId"
	| "accessClientSecretCiphertext"
	| "accessClientSecretIv"
	| "accessClientSecretTag"
>

// In-isolate value cache for the runtime-config lookup, served
// stale-while-revalidate. Workers reuse an isolate across many requests, so a
// module-scoped memo lets a warm isolate resolve config with ZERO network.
//
// SWR rather than a hard TTL because expiry used to mean *block*, and blocking
// here is disastrous: the read sits synchronously in front of every widget
// query on a dashboard. Production traces over 7 days measured 1079 blocking
// resolutions at a p50 of 2547ms — one of them 6020ms, in a request whose two
// actual ClickHouse queries took 135ms and 158ms. The config it was fetching
// changes only on BYO-CH onboarding/rotation.
//
//   now <  freshUntil  -> serve, no work
//   now <  hardUntil   -> serve the stale value AND refresh in the background
//   otherwise          -> block on Postgres (cold isolate, or a memo so idle
//                         that no background refresh ever completed)
//
// The SOFT TTL is what bounds staleness. Every write through settings admin busts
// the memo AND the shared edge-cache entry, but the memo only in the isolate
// that served the write — other isolates converge by re-reading at the soft TTL
// (which now hits the shared entry, not Postgres). That degree of staleness is
// safe because the warehouse executor self-heals on `WarehouseAuthError`: it
// calls `invalidateRuntimeConfig` and retries once, so a credential rotation
// costs the first request one extra round-trip instead of costing the org every
// request until the entry ages out.
//
// The HARD ceiling is not a staleness bound — it is an isolate-lifetime backstop.
// A background refresh is best-effort: it is forked into the triggering request's
// scope and interrupted if that request finishes first (see
// `refreshCachedSettings`). Without a ceiling, a pathological isolate serving
// only sub-refresh-length requests could serve one value forever. It is set well
// past a typical Workers isolate lifetime so that the blocking read happens once
// per cold isolate and never again — a bursty dashboard workload (idle isolate,
// then a widget fan-out) must not pay it on the first query of every burst, with
// the rest of the fan-out queued behind it.
const ORG_CH_CONFIG_MEMO_TTL_MS = 300_000
const ORG_CH_CONFIG_MEMO_HARD_MS = 21_600_000

/**
 * Shared tier between the in-isolate memo and Postgres, on the Workers Cache
 * API. This is the tier that keeps queries off the database; the memo in front
 * of it only saves the ~10ms read.
 *
 * Six hours here, five minutes on the memo, and the asymmetry is the point.
 * Lengthening the MEMO would not avoid a single database read — past its soft
 * TTL the refresh lands on this entry, not Postgres — it would only widen the
 * window in which an isolate that missed a write keeps serving the old value,
 * since a write can evict this shared entry for everyone but can only evict the
 * memo of the isolate that served it. So the long TTL belongs on the tier that
 * can be invalidated globally, and the short one on the tier that cannot.
 *
 * Holds the ENCRYPTED projection, exactly as the memo does — see
 * `CachedChSettings`. That property matters more here than in an isolate-local
 * map, so the envelope must never be flattened into plaintext.
 */
export const ORG_CH_CONFIG_CACHE_BUCKET = "org-ch-config"
const ORG_CH_CONFIG_CACHE_TTL_SECONDS = 21_600
/** How long a password that did not open straight from Postgres goes without another read of its row. */
const UNOPENABLE_PASSWORD_RECHECK_MS = 60_000

interface RuntimeConfigMemoEntry {
	readonly value: CachedChSettings | null
	readonly freshUntil: number
	readonly hardUntil: number
}
const runtimeConfigMemo = new Map<string, RuntimeConfigMemoEntry>()

/**
 * Recent failures of the blocking read, so one unreachable origin is not
 * re-discovered by every caller.
 *
 * Only successes were ever memoized, which meant a failing Postgres cost every
 * branch of an in-request fan-out its own full dial budget — the 22-per-trace
 * shape described below, at ~10s each. Giving each request a single socket did
 * not help: that reduced how many dials a HEALTHY request makes, not how many a
 * failing one retries.
 *
 * Held for seconds, not the success TTL. The cost of being wrong is bounded and
 * symmetric: an org whose database recovers within the window waits it out, and
 * in exchange a degraded origin stops being hammered by callers that would each
 * spend 10s failing. Failing fast also returns outbound connection slots, which
 * is what lets the isolate recover at all.
 */
const ORG_CH_CONFIG_FAILURE_TTL_MS = 2_000
interface RuntimeConfigFailureEntry {
	readonly error: OrgClickHouseSettingsPersistenceError
	readonly atMs: number
}
const runtimeConfigFailures = new Map<string, RuntimeConfigFailureEntry>()

// Dedup marker for in-flight background refreshes, so N concurrent widget
// requests that all find the same stale entry fork ONE Postgres read rather
// than N.
//
// Deliberately a plain `Map` of timestamps and not a shared `Deferred`/`Fiber`/
// `Promise`: Cloudflare ties I/O objects to the request that created them, so a
// follower awaiting a leader's in-flight Effect can fail with "Cannot perform
// I/O on behalf of a different request" (the same hazard documented in
// `EdgeCacheService.getOrCompute`). Inert data is safe to share across
// requests; I/O handles are not. Followers here don't wait for the leader —
// they serve the stale value they already have.
//
// The age check is the backstop for a marker whose fiber died without running
// its finalizer (isolate eviction); `Effect.ensuring` covers the normal paths,
// including interruption.
const refreshInFlight = new Map<string, number>()
const REFRESH_MARKER_STALE_MS = 10_000

/**
 * Drop an org's memoized runtime config, for writers that live OUTSIDE this
 * service and so have no service instance to call — today the schema-apply
 * workflow, which stamps `schema_version`/`sync_status` on the row directly.
 *
 * The two maps must always be cleared together: a refresh forked before a write
 * must not land after it and restore the value that was just dropped.
 *
 * The workflow runs in its own isolate, so this clears that isolate's memo and
 * not the API's — API isolates still converge at `ORG_CH_CONFIG_MEMO_TTL_MS`.
 * It exists so the invariant "every writer of this row busts the memo" holds at
 * every write site rather than at most of them.
 */
export const invalidateOrgRuntimeConfigMemo = (orgId: string): void => {
	runtimeConfigMemo.delete(orgId)
	refreshInFlight.delete(orgId)
	// Third map, same rule: a stale failure must not outlive an explicit
	// invalidation and turn a fresh write into a spurious read error.
	runtimeConfigFailures.delete(orgId)
}

/**
 * Projection of the settings row memoized by `resolveRuntimeConfig`. Holds the
 * ENCRYPTED password material (ciphertext/iv/tag) — never the plaintext — so
 * decryption still happens per-request after the memo. `null` encodes "no BYO
 * ClickHouse row" (the common managed-org case), memoized too so managed orgs
 * stop paying the Postgres round-trip just to learn "use Tinybird".
 */
const CachedChSettings = Schema.Struct({
	schemaVersion: Schema.NullOr(Schema.String),
	chUrl: Schema.String,
	chUser: Schema.String,
	chDatabase: Schema.String,
	chPasswordCiphertext: Schema.NullOr(Schema.String),
	chPasswordIv: Schema.NullOr(Schema.String),
	chPasswordTag: Schema.NullOr(Schema.String),
	accessClientId: Schema.NullOr(Schema.String),
	accessClientSecretCiphertext: Schema.NullOr(Schema.String),
	accessClientSecretIv: Schema.NullOr(Schema.String),
	accessClientSecretTag: Schema.NullOr(Schema.String),
})
type CachedChSettings = typeof CachedChSettings.Type

/**
 * What actually goes into the edge cache.
 *
 * Deliberately an envelope rather than a bare `CachedChSettings | null`.
 * `getOrCompute` treats `read.value !== undefined` as a hit, so a stored `null`
 * would work only for as long as the backend keeps distinguishing "no entry"
 * from "entry holding null" through a JSON round-trip. Managed orgs — the
 * common case — are exactly the ones that cache `null`, so if that distinction
 * ever slipped, the majority of orgs would silently never cache and the tier
 * would look like it was working while doing nothing.
 */
const CachedChSettingsEnvelope = Schema.Struct({
	settings: Schema.NullOr(CachedChSettings),
})

const toCachedChSettings = (row: CachedSettingsRow): CachedChSettings => ({
	schemaVersion: row.schemaVersion,
	chUrl: row.chUrl,
	chUser: row.chUser,
	chDatabase: row.chDatabase,
	chPasswordCiphertext: row.chPasswordCiphertext,
	chPasswordIv: row.chPasswordIv,
	chPasswordTag: row.chPasswordTag,
	accessClientId: row.accessClientId,
	accessClientSecretCiphertext: row.accessClientSecretCiphertext,
	accessClientSecretIv: row.accessClientSecretIv,
	accessClientSecretTag: row.accessClientSecretTag,
})

export const toOrgClickHousePersistenceError = (error: unknown) =>
	new OrgClickHouseSettingsPersistenceError({
		message: error instanceof Error ? error.message : "Org ClickHouse settings persistence failed",
	})

export const toOrgClickHouseEncryptionError = (message: string) =>
	new OrgClickHouseSettingsEncryptionError({ message })

const decryptToken = (
	keyring: SecretKeyring,
	ref: ClickHousePasswordRef,
	encrypted: EncryptedValue,
): Effect.Effect<string, OrgClickHouseSettingsEncryptionError> =>
	openSecret(keyring, clickHousePasswordSlot, ref, encrypted, () =>
		toOrgClickHouseEncryptionError("Failed to decrypt ClickHouse password"),
	)

const decryptAccessSecret = (
	keyring: SecretKeyring,
	ref: ClickHousePasswordRef,
	encrypted: EncryptedValue,
): Effect.Effect<string, OrgClickHouseSettingsEncryptionError> =>
	openSecret(keyring, clickHouseAccessSecretSlot, ref, encrypted, () =>
		toOrgClickHouseEncryptionError("Failed to decrypt ClickHouse Access client secret"),
	)

// `orgId` is the org the row (or its cache entry) was looked up by.
export const decryptStoredClickHousePassword = (
	keyring: SecretKeyring,
	orgId: OrgId,
	row: Pick<OrgClickHouseSettingsRow, "chUrl" | "chPasswordCiphertext" | "chPasswordIv" | "chPasswordTag">,
): Effect.Effect<string, OrgClickHouseSettingsEncryptionError> =>
	row.chPasswordCiphertext !== null && row.chPasswordIv !== null && row.chPasswordTag !== null
		? decryptToken(
				keyring,
				{ orgId, chUrl: row.chUrl },
				{
					ciphertext: row.chPasswordCiphertext,
					iv: row.chPasswordIv,
					tag: row.chPasswordTag,
				},
			)
		: Effect.succeed("")

export const decryptStoredClickHouseAccessSecret = (
	keyring: SecretKeyring,
	orgId: OrgId,
	row: Pick<
		OrgClickHouseSettingsRow,
		"chUrl" | "accessClientSecretCiphertext" | "accessClientSecretIv" | "accessClientSecretTag"
	>,
): Effect.Effect<string, OrgClickHouseSettingsEncryptionError> =>
	row.accessClientSecretCiphertext !== null &&
	row.accessClientSecretIv !== null &&
	row.accessClientSecretTag !== null
		? decryptAccessSecret(
				keyring,
				{ orgId, chUrl: row.chUrl },
				{
					ciphertext: row.accessClientSecretCiphertext,
					iv: row.accessClientSecretIv,
					tag: row.accessClientSecretTag,
				},
			)
		: Effect.succeed("")

/** Pick per-org Access headers first, falling back to env-level Access credentials over HTTPS. */
export const resolveClickHouseAccessHeaders = (
	orgAccess: {
		readonly accessClientId?: string | null | undefined
		readonly accessClientSecret?: string | null | undefined
	},
	envAccess: {
		readonly CLICKHOUSE_ACCESS_CLIENT_ID: Option.Option<string>
		readonly CLICKHOUSE_ACCESS_CLIENT_SECRET: Option.Option<Redacted.Redacted>
	},
	url: string,
): Readonly<Record<string, string>> | undefined => {
	const isHttps = Str.startsWith("https://")(Str.toLowerCase(Str.trim(url)))
	if (!isHttps) return undefined
	const orgClientId = Str.trim(orgAccess.accessClientId ?? "")
	const orgClientSecret = Str.trim(orgAccess.accessClientSecret ?? "")
	if (orgClientId.length > 0 && orgClientSecret.length > 0) {
		return {
			"CF-Access-Client-Id": orgClientId,
			"CF-Access-Client-Secret": orgClientSecret,
		}
	}
	return Option.match(
		Option.all([envAccess.CLICKHOUSE_ACCESS_CLIENT_ID, envAccess.CLICKHOUSE_ACCESS_CLIENT_SECRET]),
		{
			onNone: () => undefined,
			onSome: ([id, secret]) => ({
				"CF-Access-Client-Id": id,
				"CF-Access-Client-Secret": Redacted.value(secret),
			}),
		},
	)
}

export const validateClickHouseCredentialTransport = (
	url: string,
	password: string,
	hasAccessCredentials = false,
): Effect.Effect<void, OrgClickHouseSettingsValidationError> =>
	Effect.fromResult(parseExternalUrl(url)).pipe(
		Effect.mapError(
			(error) =>
				new OrgClickHouseSettingsValidationError({
					message:
						error.reason === "invalid_url" ? "Stored ClickHouse URL is invalid" : error.message,
				}),
		),
		Effect.flatMap((parsed) =>
			(password.length > 0 || hasAccessCredentials) && parsed.protocol !== "https:"
				? Effect.fail(
						new OrgClickHouseSettingsValidationError({
							message:
								password.length > 0
									? "ClickHouse URLs must use HTTPS when a password is configured"
									: "ClickHouse URLs must use HTTPS when Access credentials are configured",
						}),
					)
				: Effect.void,
		),
	)

/**
 * The bundled ClickHouse migrations, DDL parser and schema version: about 1 MB of source that only
 * an org with its own ClickHouse, or the schema admin endpoints, ever reads. Imported on first use
 * so a managed org's cold request never compiles it.
 */
export const loadClickHouseSchema = Effect.promise(() => import("@maple/domain/clickhouse"))

export interface OrgClickHouseRuntimeConfigApi {
	readonly resolveRuntimeConfig: (
		orgId: OrgId,
	) => Effect.Effect<
		Option.Option<RuntimeBackendConfig>,
		| OrgClickHouseSettingsPersistenceError
		| OrgClickHouseSettingsEncryptionError
		| OrgClickHouseSettingsStoredConfigInvalidError
	>
	/**
	 * Warm the runtime-config memo for many orgs in ONE Postgres round-trip.
	 *
	 * For a caller that is about to fan out across orgs (the alerting tick), the
	 * per-org `resolveRuntimeConfig` read is the wrong shape: every concurrent
	 * sibling misses the memo, because none of them has finished writing it yet.
	 * That is why no shared cache tier ever fixed this — a cache turns N Postgres
	 * reads into N cache reads that contend for the same connection budget. The
	 * fix is to collapse them into one read *before* the fan-out starts.
	 *
	 * Orgs with no settings row are memoized as `null` (the managed/Tinybird
	 * answer), which is the common case and the biggest win — otherwise every
	 * managed org re-reads Postgres forever to be told again that it has no row.
	 *
	 * Best-effort by contract: entries that are still fresh are left alone, so
	 * this can never un-stale a newer write, and callers may ignore its failure
	 * and fall back to per-org resolution.
	 */
	readonly primeRuntimeConfigs: (
		orgIds: ReadonlyArray<OrgId>,
	) => Effect.Effect<void, OrgClickHouseSettingsPersistenceError>
	/**
	 * Drop this org's cached runtime config, returning whether a BYO override was
	 * actually dropped.
	 *
	 * `resolveRuntimeConfig` serves its answer from a stale-tolerant memo, so a
	 * credential rotation keeps resolving to the retired password until the entry
	 * ages out. The warehouse executor calls this on `WarehouseAuthError` and
	 * retries once; the boolean gates that retry, so an auth failure against the
	 * shared managed credential is not run twice.
	 */
	readonly invalidateRuntimeConfig: (orgId: OrgId) => Effect.Effect<boolean>
	/**
	 * Whether the ingest gateway is currently routing this org's frames to its
	 * own ClickHouse (vs. falling back to managed Tinybird). Mirror of the
	 * gateway's `clickhouse_ready` gate — read paths for gateway-written data
	 * consult this to hit the warehouse the write actually landed in.
	 */
	readonly isWarehouseWriteReady: (
		orgId: OrgId,
	) => Effect.Effect<boolean, OrgClickHouseSettingsPersistenceError>
}

export class OrgClickHouseRuntimeConfig extends Context.Service<
	OrgClickHouseRuntimeConfig,
	OrgClickHouseRuntimeConfigApi
>()("@maple/backend/services/org/OrgClickHouseRuntimeConfig", {
	make: Effect.gen(function* () {
		const database = yield* Database
		// Keep the existing log and span names for schema-drift alerts and saved queries.
		const dbExecute = makeDbExecute(
			database,
			"OrgClickHouseSettingsService",
			toOrgClickHousePersistenceError,
		)
		const env = yield* Env
		const keyring = yield* secretKeyringFromEnv(env, toOrgClickHouseEncryptionError)
		// Dev-only way past a per-org BYO row; the environment gate keeps it off deploys.
		const ignoreOrgClickHouse = env.MAPLE_ENVIRONMENT === "development" && env.MAPLE_IGNORE_ORG_CLICKHOUSE
		// Shared by every caller of the org, so never filed under a caller's cache partition.
		const cache = yield* EdgeCacheService
		const edgeCache = sharedAcrossPartitions(cache)

		// The hot-path read: only the columns that end up in `CachedChSettings`.
		// `selectActiveRow`'s `SELECT *` pulls all 14 including the migration
		// bookkeeping, none of which this path looks at — and this is the read that
		// runs on every warehouse query.
		const selectCachedRow = Effect.fn("OrgClickHouseSettingsService.selectCachedRow")(function* (
			orgId: OrgId,
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(OrgClickHouseSettings)
						.select(
							"schemaVersion",
							"syncStatus",
							"chUrl",
							"chUser",
							"chDatabase",
							"chPasswordCiphertext",
							"chPasswordIv",
							"chPasswordTag",
							"accessClientId",
							"accessClientSecretCiphertext",
							"accessClientSecretIv",
							"accessClientSecretTag",
						)
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			)
			return Option.fromNullishOr(rows[0])
		})

		/**
		 * Drop the shared edge-cache entry for an org. Best-effort by contract —
		 * `invalidate` logs and swallows backend failures, and the entry expires on
		 * its TTL regardless.
		 */
		const invalidateSharedRuntimeConfig = (orgId: OrgId): Effect.Effect<void> =>
			edgeCache.invalidate({ bucket: ORG_CH_CONFIG_CACHE_BUCKET, key: orgId })

		// Bust the cached runtime config for an org after any write to its settings
		// row, so the next warehouse query re-resolves rather than serving a stale
		// value.
		//
		// Both tiers, always. Dropping only the memo would leave the shared entry
		// to serve the pre-write value back to every OTHER isolate for the full
		// six hours — the write would look applied to whoever made it and to
		// nobody else.
		const invalidateRuntimeConfig = (orgId: OrgId): Effect.Effect<boolean> =>
			Effect.gen(function* () {
				// Whether this org had a BYO row cached is the caller's retry gate (see
				// `invalidateRuntimeConfig`), so read before deleting. A memo entry
				// holding `null` means "we know this org is managed" — invalidating that
				// changes no routing decision, so it does not count as a hit.
				const memoized = runtimeConfigMemo.get(orgId)
				const hadOverride = memoized !== undefined && memoized.value !== null
				invalidateOrgRuntimeConfigMemo(orgId)
				yield* invalidateSharedRuntimeConfig(orgId)
				return hadOverride
			})

		// The narrow Postgres read behind the memo. Returns the ENCRYPTED row
		// projection (or `null` for a managed org); decryption happens per-request
		// in `resolveRuntimeConfig`, so plaintext credentials never enter a cache.
		const readSettingsFromPostgres = (orgId: OrgId) =>
			selectCachedRow(orgId).pipe(
				Effect.map((row) => (Option.isSome(row) ? toCachedChSettings(row.value) : null)),
			)

		const storeCachedSettings = (orgId: OrgId, value: CachedChSettings | null, nowMs: number) => {
			runtimeConfigMemo.set(orgId, {
				value,
				freshUntil: Num.sum(nowMs, ORG_CH_CONFIG_MEMO_TTL_MS),
				hardUntil: Num.sum(nowMs, ORG_CH_CONFIG_MEMO_HARD_MS),
			})
		}

		// Batched sibling of `selectCachedRow`, same projection plus `orgId` so the
		// rows can be keyed back to the orgs that were asked for. One statement for
		// the whole set: the dial is the cost, not the row count.
		const selectCachedRowsForOrgs = Effect.fn("OrgClickHouseSettingsService.selectCachedRowsForOrgs")(
			function* (orgIds: ReadonlyArray<OrgId>) {
				const rows = yield* dbExecute((db) =>
					db.run(
						PG.from(OrgClickHouseSettings)
							.select(
								"orgId",
								"schemaVersion",
								"syncStatus",
								"chUrl",
								"chUser",
								"chDatabase",
								"chPasswordCiphertext",
								"chPasswordIv",
								"chPasswordTag",
								"accessClientId",
								"accessClientSecretCiphertext",
								"accessClientSecretIv",
								"accessClientSecretTag",
							)
							.where(($) => [$.orgId.in_(...orgIds)]),
					),
				)
				return rows
			},
		)

		const primeRuntimeConfigs = Effect.fn("OrgClickHouseSettingsService.primeRuntimeConfigs")(function* (
			orgIds: ReadonlyArray<OrgId>,
		) {
			const nowMs = yield* Clock.currentTimeMillis
			// Only orgs whose entry is absent or no longer fresh. Skipping the
			// fresh ones is what makes this safe to call unconditionally: priming
			// can never overwrite a newer value with an older read.
			const pending = Arr.dedupe(
				Arr.filter(orgIds, (orgId) => {
					const memoized = runtimeConfigMemo.get(orgId)
					return memoized === undefined || nowMs >= memoized.freshUntil
				}),
			)
			yield* Effect.annotateCurrentSpan({
				"maple.clickhouse.config.prime_requested": orgIds.length,
				"maple.clickhouse.config.primed_orgs": pending.length,
			})
			if (Arr.isReadonlyArrayEmpty(pending)) return

			const rows = yield* selectCachedRowsForOrgs(pending)
			const byOrgId = new Map(Arr.map(rows, (row) => [row.orgId, row] as const))
			const writeNowMs = yield* Clock.currentTimeMillis
			for (const orgId of pending) {
				const row = Option.fromUndefinedOr(byOrgId.get(orgId))
				storeCachedSettings(
					orgId,
					Option.match(row, { onNone: () => null, onSome: toCachedChSettings }),
					writeNowMs,
				)
			}
		})

		// The cached settings row behind `resolveRuntimeConfig`.
		//
		// `selectCachedRow` is a Postgres round-trip on the hot path of EVERY
		// warehouse SQL execution, and the bucket-cache fan-out re-runs it once per
		// missing range — so this must not block. A module-scoped in-isolate memo
		// answers it with zero network, and past its soft TTL it keeps answering
		// from the stale value while a background fiber refreshes it.
		//
		// Behind the memo sits ONE shared tier, on the Workers Cache API. Two
		// earlier attempts at this were reverted, and the difference is worth
		// spelling out, because the naive reading of that history ("a shared cache
		// cannot work here") is too strong and would rule out the case it does fix.
		//
		// The first attempt (a 1h edge-cache entry) measured, over 7 days: 241
		// completed reads at a span p50 of 26ms, against 1079 abandoned at the 40ms
		// deadline costing a p50 of 2547ms — because `cache.match()` cannot be
		// cancelled, so the abandoned read kept holding one of the Worker's six
		// connection slots and the Postgres fallback queued behind it. The second
		// (#387) moved the tier to Workers KV on the theory that a KV `get` is a
		// cancellable subrequest; it was worse (92ms completed vs 6ms on the Cache
		// API, 79% still hitting the deadline) and `apps/alerting`, which was most
		// of the volume, has no KV binding at all.
		//
		// What actually drove that 82% abandonment was CONCURRENCY WITHIN ONE
		// REQUEST, not the tier. A `cache.match()` occupies one of the six
		// connection slots while it waits for headers, so the timeout rate scales
		// with how many reads a single request issues — measured at 8.4% for one
		// read and 35.9% for four (see `DEFAULT_EDGE_CACHE_READ_TIMEOUT_MS`). The
		// org-config bucket was being read 22 times in a single alerting request
		// (106 traces doing 22 resolutions each, half of all of them). Those reads
		// congested each other, and each abandoned one held a slot the Postgres
		// fallback then queued behind.
		//
		// That fan-out is gone: `AlertsService` now calls `primeRuntimeConfigs` to
		// resolve the whole set in one statement, and the HTTP query paths call
		// `warehouse.warmRoute` once per request before fanning out. What remains is
		// the opposite shape — a dashboard load fires 5-17 parallel requests that
		// land on DIFFERENT cold isolates, one config read each, before any
		// warehouse `fetch()` is holding a slot. Measured in bursts of 17, 9, 9, 9,
		// 8, 8 blocking reads in a single second. A per-isolate memo cannot help
		// across isolates and neither can `warmRoute`; a shared entry can, because
		// the first isolate to resolve populates it for the rest.
		//
		// So: one read per request, issued before the warehouse queries. Do NOT
		// reintroduce a per-org cache read inside a fan-out — prime instead.
		//
		// The read deadline is deliberately left at the default. Raising it looks
		// tempting given how expensive `compute` is here, but the latency
		// distribution is bimodal, not long-tailed: a read that will succeed has
		// done so by ~20ms, the entire 40-249ms band is 0.5% of reads, and anything
		// past that is hung rather than slow. A longer deadline would buy almost no
		// extra hits and charge the full deadline to every hung read.
		//
		// `skipReadWhenSlotsHeld` because this bucket's timeouts are exactly the
		// reads issued while other outbound I/O holds a connection slot — a shape
		// the per-isolate breaker can never learn, since each isolate reads this
		// bucket at most once per memo window (measured: the most timeouts of any
		// bucket, zero breaker skips). With `compute` a ~20ms indexed row read,
		// skipping straight to Postgres beats a 40ms deadline gamble that loses
		// 27% of the time at a p50 of 621ms per loss.
		const readSharedOrPostgres = (orgId: OrgId) =>
			edgeCache
				.getOrCompute(
					{
						bucket: ORG_CH_CONFIG_CACHE_BUCKET,
						key: orgId,
						ttlSeconds: ORG_CH_CONFIG_CACHE_TTL_SECONDS,
						schema: CachedChSettingsEnvelope,
						skipReadWhenSlotsHeld: true,
					},
					readSettingsFromPostgres(orgId).pipe(Effect.map((settings) => ({ settings }))),
				)
				.pipe(
					Effect.tap((result) =>
						Effect.annotateCurrentSpan(
							"maple.clickhouse.config.source",
							result.hit ? "edge_cache" : "postgres",
						),
					),
					Effect.map((result) => result.value.settings),
				)

		/**
		 * Refresh a stale memo entry without making the caller wait for it.
		 *
		 * Forked into the *triggering request's* scope, never detached. This is the
		 * whole correctness argument: Cloudflare owns I/O objects per-request, so a
		 * fiber that outlives its request and then touches a socket it opened there
		 * fails with "Cannot perform I/O on behalf of a different request".
		 * `Effect.forkIn(scope)` guarantees interruption when the request scope
		 * closes, so every socket this fiber opens is opened and consumed inside the
		 * request that created it.
		 *
		 * Interruption is a no-op for correctness: the memo is written only on
		 * success, so an interrupted refresh leaves the stale entry exactly as it
		 * was and the next request tries again. The work is a ~26ms Postgres read
		 * racing warehouse queries that take an order of magnitude longer, so it
		 * lands well before the scope closes in practice.
		 *
		 * `waitUntil` is deliberately NOT used: the worker never passes Cloudflare's
		 * `ExecutionContext` into the Effect graph (see `worker.ts`), and reaching it
		 * through a module-scoped mutable would register one request's refresh on
		 * another's context — manufacturing the very hazard above.
		 *
		 * Failures are swallowed after a warning: this is a cache refresh, and the
		 * real query behind it reports failures with proper context.
		 */
		const refreshCachedSettings = Effect.fnUntraced(function* (orgId: OrgId, nowMs: number) {
			const startedAt = refreshInFlight.get(orgId)
			if (startedAt !== undefined && Num.subtract(nowMs, startedAt) < REFRESH_MARKER_STALE_MS)
				return false
			refreshInFlight.set(orgId, nowMs)

			// Through the shared tier, not straight to Postgres. This fires once per
			// isolate per org per soft TTL, so sending it to Postgres would mean
			// every isolate re-dialling the database every five minutes for a row
			// that changes on onboarding — most of the reads this tier exists to
			// remove. Refreshing the memo from a shared entry that writes evict is
			// the intended convergence path, not a staleness leak.
			const work = readSharedOrPostgres(orgId).pipe(
				Effect.zipWith(Clock.currentTimeMillis, (value, writeNowMs) =>
					storeCachedSettings(orgId, value, writeNowMs),
				),
				Effect.tapError((error) =>
					Effect.logWarning("Org ClickHouse config refresh failed; serving stale").pipe(
						Effect.annotateLogs({ orgId, error: String(error) }),
					),
				),
				Effect.ignore,
				// Runs on interruption too, so a scope that closes mid-refresh cannot
				// leave a marker that blocks the next refresh for REFRESH_MARKER_STALE_MS.
				Effect.ensuring(Effect.sync(() => refreshInFlight.delete(orgId))),
			)

			// Scoped rather than detached — see `forkRequestScoped` for why anything
			// that touches Postgres must not outlive the invocation that owns the
			// socket. This call site is where that rule was first worked out.
			yield* forkRequestScoped(work)
			return true
		})

		const resolveCachedSettings = Effect.fn("OrgClickHouseSettingsService.resolveCachedSettings")(
			function* (orgId: OrgId) {
				const nowMs = yield* Clock.currentTimeMillis
				const memoized = runtimeConfigMemo.get(orgId)

				if (memoized !== undefined && nowMs < memoized.freshUntil) {
					yield* Effect.annotateCurrentSpan({
						"maple.clickhouse.config.source": "memo",
					})
					return memoized.value
				}

				if (memoized !== undefined && nowMs < memoized.hardUntil) {
					const forked = yield* refreshCachedSettings(orgId, nowMs)
					yield* Effect.annotateCurrentSpan({
						"maple.clickhouse.config.source": "memo_stale",
						"maple.clickhouse.config.refresh_forked": forked,
						"maple.clickhouse.config.stale_age_ms": Num.subtract(
							nowMs,
							Num.subtract(memoized.freshUntil, ORG_CH_CONFIG_MEMO_TTL_MS),
						),
					})
					return memoized.value
				}

				// Reuse a very recent failure rather than re-discovering it. Checked
				// only on this branch: a usable memo above never reaches Postgres, so
				// a blip can never take a served org offline — only callers that were
				// going to make the blocking read anyway are short-circuited.
				const failed = runtimeConfigFailures.get(orgId)
				if (failed !== undefined && Num.subtract(nowMs, failed.atMs) < ORG_CH_CONFIG_FAILURE_TTL_MS) {
					yield* Effect.annotateCurrentSpan({
						"maple.clickhouse.config.source": "postgres_failed",
						"maple.clickhouse.config.failure_reused": true,
					})
					return yield* failed.error
				}

				// Overwritten by `readSharedOrPostgres` on success; setting it first
				// leaves failures attributed to the Postgres compute path.
				yield* Effect.annotateCurrentSpan({
					"maple.clickhouse.config.source": "postgres",
				})
				const cached = yield* readSharedOrPostgres(orgId).pipe(
					Effect.tapError((error) =>
						Effect.sync(() => runtimeConfigFailures.set(orgId, { error, atMs: nowMs })),
					),
				)
				runtimeConfigFailures.delete(orgId)
				storeCachedSettings(orgId, cached, nowMs)
				return cached
			},
		)

		/**
		 * Ciphertexts that did not open straight from Postgres, so a broken row is not re-read per
		 * call. A marker expires: the reseal pass may repair the row behind the cache.
		 */
		const unopenableSecrets = new Map<
			OrgId,
			{
				readonly passwordCiphertext: string | null
				readonly accessCiphertext: string | null
				readonly atMs: number
			}
		>()

		const decryptCachedSecrets = (orgId: OrgId, cached: CachedChSettings) =>
			Effect.all({
				password: decryptStoredClickHousePassword(keyring, orgId, cached),
				accessClientSecret: decryptStoredClickHouseAccessSecret(keyring, orgId, cached),
			})

		/**
		 * Opens the cached password and Access secret, retrying once from Postgres on decrypt failure
		 * so a stale cache entry survives key rotation or resealing.
		 */
		const openCachedSecrets = (orgId: OrgId, cached: CachedChSettings) =>
			decryptCachedSecrets(orgId, cached).pipe(
				Effect.map(({ password, accessClientSecret }) => ({
					settings: cached,
					password,
					accessClientSecret,
				})),
				Effect.catchTag("@maple/http/errors/OrgClickHouseSettingsEncryptionError", (error) =>
					Effect.gen(function* () {
						const nowMs = yield* Clock.currentTimeMillis
						const marker = unopenableSecrets.get(orgId)
						if (
							marker !== undefined &&
							marker.passwordCiphertext === cached.chPasswordCiphertext &&
							marker.accessCiphertext === cached.accessClientSecretCiphertext &&
							Num.subtract(nowMs, marker.atMs) < UNOPENABLE_PASSWORD_RECHECK_MS
						) {
							return yield* error
						}
						yield* invalidateRuntimeConfig(orgId)
						const fresh = yield* resolveCachedSettings(orgId)
						if (fresh === null) return null
						const { password, accessClientSecret } = yield* decryptCachedSecrets(
							orgId,
							fresh,
						).pipe(
							Effect.tapError(() =>
								Effect.sync(() =>
									unopenableSecrets.set(orgId, {
										passwordCiphertext: fresh.chPasswordCiphertext,
										accessCiphertext: fresh.accessClientSecretCiphertext,
										atMs: nowMs,
									}),
								),
							),
						)
						return { settings: fresh, password, accessClientSecret }
					}),
				),
			)

		const resolveRuntimeConfig = Effect.fn("OrgClickHouseSettingsService.resolveRuntimeConfig")(
			function* (orgId: OrgId) {
				if (ignoreOrgClickHouse) {
					yield* Effect.annotateCurrentSpan("maple.clickhouse.config.source", "ignored_dev")
					return Option.none<RuntimeBackendConfig>()
				}
				const cached = yield* resolveCachedSettings(orgId)

				if (cached === null) {
					return Option.none<RuntimeBackendConfig>()
				}
				// Reads use the org's ClickHouse when configured; annotate drift so stale
				// schema_version rows surface in telemetry.
				const { clickHouseSchemaVersion } = yield* loadClickHouseSchema
				yield* Effect.annotateCurrentSpan(
					"maple.clickhouse.schema_drift",
					cached.schemaVersion !== clickHouseSchemaVersion,
				)
				const opened = yield* openCachedSecrets(orgId, cached)
				if (opened === null) {
					return Option.none<RuntimeBackendConfig>()
				}
				const { settings, password, accessClientSecret } = opened
				const accessClientId = Str.trim(settings.accessClientId ?? "")
				const hasAccessCredentials = accessClientId.length > 0 && accessClientSecret.length > 0
				yield* validateClickHouseCredentialTransport(
					settings.chUrl,
					password,
					hasAccessCredentials,
				).pipe(
					Effect.mapError(
						(cause) =>
							new OrgClickHouseSettingsStoredConfigInvalidError({
								message: cause.message,
								cause,
							}),
					),
				)
				return Option.some<RuntimeBackendConfig>({
					backend: "clickhouse",
					url: settings.chUrl,
					user: settings.chUser,
					password,
					database: settings.chDatabase,
					...(hasAccessCredentials ? { accessClientId, accessClientSecret } : undefined),
				})
			},
		)

		// Mirror the ingest gateway's `clickhouse_ready` gate (apps/ingest/src/main.rs
		// `native_destination_for` + its routing query:
		// `sync_status = 'connected' AND schema_version = CLICKHOUSE_SCHEMA_VERSION`).
		// The gateway only writes an org's frames to its own ClickHouse when this
		// holds; otherwise it falls back to managed Tinybird. Reads of gateway-written
		// data (e.g. the Cloudflare poller's `metrics_sum` rows) must consult this same
		// gate so they resolve to the warehouse the write actually landed in.
		//
		// Unlike `resolveRuntimeConfig` — which deliberately ignores readiness because
		// the org's own collector writes traces/logs straight to its CH regardless —
		// this gate matters for data whose ONLY writer is the readiness-aware gateway.
		//
		// Deliberately NOT behind `resolveCachedSettings`, even though it is the same
		// row. That path memoizes per isolate for 5 minutes, and this gate decides
		// which warehouse a read is answered from: a stale `false` right after
		// onboarding flips sends reads to Tinybird while the gateway is already
		// writing to the org's ClickHouse, so the data silently goes missing until the
		// memo expires. It reads the narrow projection rather than `SELECT *`, but it
		// reads it fresh.
		const isWarehouseWriteReady = Effect.fn("OrgClickHouseSettingsService.isWarehouseWriteReady")(
			function* (orgId: OrgId) {
				if (ignoreOrgClickHouse) return false
				const row = yield* selectCachedRow(orgId)
				if (Option.isNone(row) || row.value.syncStatus !== "connected") return false
				const { clickHouseSchemaVersion } = yield* loadClickHouseSchema
				return row.value.schemaVersion === clickHouseSchemaVersion
			},
		)

		return {
			resolveRuntimeConfig,
			primeRuntimeConfigs,
			invalidateRuntimeConfig,
			isWarehouseWriteReady,
		} satisfies OrgClickHouseRuntimeConfigApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make)
}
