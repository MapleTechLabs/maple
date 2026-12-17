// SAFETY-FILE: JSON rows here come from fixed internal formats and are validated before domain use.
// BOUNDARY: This module intentionally carries opaque values; callers decode them before domain use.
import { makeSchemaApplication } from "./clickhouse-schema-application"
import {
	OrgClickHouseRuntimeConfig,
	decryptStoredClickHouseAccessSecret,
	decryptStoredClickHousePassword,
	loadClickHouseSchema,
	resolveClickHouseAccessHeaders,
	toOrgClickHouseEncryptionError,
	toOrgClickHousePersistenceError,
	validateClickHouseCredentialTransport,
} from "./OrgClickHouseRuntimeConfig"
import { BRING_YOUR_OWN_CLOUD_FEATURE_ID, customerHasFlag } from "@maple/domain/billing"
import * as Policy from "@maple/domain/policy"
import {
	IsoDateTimeString,
	type OrgClickHouseApplySchemaStarted,
	type OrgClickHouseApplySchemaStatus,
	OrgClickHouseCollectorConfigResponse,
	OrgClickHouseSchemaDiffResponse,
	OrgClickHouseSettingsDeleteResponse,
	OrgClickHouseSettingsEncryptionError,
	OrgClickHouseSettingsForbiddenError,
	OrgClickHouseSettingsPersistenceError,
	OrgClickHouseSettingsResponse,
	OrgClickHouseSettingsUpstreamRejectedError,
	OrgClickHouseSettingsUpstreamUnavailableError,
	OrgClickHouseSettingsValidationError,
	type OrgClickHouseSettingsUpsertRequest,
	OrgId,
	UserId,
} from "@maple/domain/http"
import type { ActualTable, DesiredTable, TableDiffEntry } from "@maple/domain/clickhouse"
import { EdgeCacheService, sharedAcrossPartitions } from "@maple/cache"
import * as PG from "@maple-dev/effect-orm/postgres"
import { escapeClickHouseString } from "@maple-dev/effect-orm/sql"
import { OrgClickHouseSettings, type OrgClickHouseSettingsRow } from "@maple/db/tables"
import {
	Array as Arr,
	Clock,
	Context,
	DateTime,
	Duration,
	Effect,
	Layer,
	Number as Num,
	Option,
	Ref,
	Schedule,
	Schema,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http"
import type { EncryptedValue } from "@maple/backend/platform/Crypto"
import { SchemaApplyWorkflow } from "@maple/backend/platform/bindings"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute } from "@maple/backend/platform/db-execute"
import { Env } from "@maple/backend/platform/Env"
import { sealSecret, secretKeyringFromEnv, type SecretKeyring } from "@maple/backend/platform/SecretBox"
import {
	clickHouseAccessSecretSlot,
	clickHousePasswordSlot,
	type ClickHousePasswordRef,
} from "@maple/backend/platform/secret-slots"
import { BillingCustomerResolver } from "@maple/backend/services/billing/BillingCustomerResolver"
import { ensureOk, readCustomerCached } from "@maple/backend/services/billing/autumn-client"
import { AutumnClient } from "@maple/backend/services/billing/autumn-http"
import { readTextWithin, validateExternalUrl } from "@maple/safe-fetch"

type ActiveRow = OrgClickHouseSettingsRow

const decodeIsoDateTimeStringSync = Schema.decodeUnknownSync(IsoDateTimeString)

export { decodeSkippedEntries } from "./clickhouse-schema-application"

export interface OrgClickHouseSettingsServiceApi {
	readonly get: (
		orgId: OrgId,
		permissions: Policy.Grants,
	) => Effect.Effect<
		OrgClickHouseSettingsResponse,
		OrgClickHouseSettingsForbiddenError | OrgClickHouseSettingsPersistenceError
	>
	readonly upsert: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
		payload: OrgClickHouseSettingsUpsertRequest,
	) => Effect.Effect<
		OrgClickHouseSettingsResponse,
		| OrgClickHouseSettingsForbiddenError
		| OrgClickHouseSettingsValidationError
		| OrgClickHouseSettingsPersistenceError
		| OrgClickHouseSettingsEncryptionError
		| OrgClickHouseSettingsUpstreamRejectedError
		| OrgClickHouseSettingsUpstreamUnavailableError
	>
	readonly delete: (
		orgId: OrgId,
		permissions: Policy.Grants,
	) => Effect.Effect<
		OrgClickHouseSettingsDeleteResponse,
		OrgClickHouseSettingsForbiddenError | OrgClickHouseSettingsPersistenceError
	>
	readonly schemaDiff: (
		orgId: OrgId,
		permissions: Policy.Grants,
	) => Effect.Effect<
		OrgClickHouseSchemaDiffResponse,
		| OrgClickHouseSettingsForbiddenError
		| OrgClickHouseSettingsValidationError
		| OrgClickHouseSettingsPersistenceError
		| OrgClickHouseSettingsEncryptionError
		| OrgClickHouseSettingsUpstreamRejectedError
		| OrgClickHouseSettingsUpstreamUnavailableError
	>
	readonly applySchema: (
		orgId: OrgId,
		userId: UserId,
		permissions: Policy.Grants,
	) => Effect.Effect<
		OrgClickHouseApplySchemaStarted,
		| OrgClickHouseSettingsForbiddenError
		| OrgClickHouseSettingsValidationError
		| OrgClickHouseSettingsPersistenceError
	>
	readonly applySchemaStatus: (
		orgId: OrgId,
		permissions: Policy.Grants,
	) => Effect.Effect<
		OrgClickHouseApplySchemaStatus,
		OrgClickHouseSettingsForbiddenError | OrgClickHouseSettingsPersistenceError
	>
	readonly collectorConfig: (
		orgId: OrgId,
		permissions: Policy.Grants,
	) => Effect.Effect<
		OrgClickHouseCollectorConfigResponse,
		| OrgClickHouseSettingsForbiddenError
		| OrgClickHouseSettingsValidationError
		| OrgClickHouseSettingsPersistenceError
		| OrgClickHouseSettingsEncryptionError
	>
}

const encryptToken = (
	keyring: SecretKeyring,
	ref: ClickHousePasswordRef,
	plaintext: string,
): Effect.Effect<EncryptedValue, OrgClickHouseSettingsEncryptionError> =>
	sealSecret(keyring, clickHousePasswordSlot, ref, plaintext, () =>
		toOrgClickHouseEncryptionError("Failed to encrypt ClickHouse password"),
	)

const encryptAccessSecret = (
	keyring: SecretKeyring,
	ref: ClickHousePasswordRef,
	plaintext: string,
): Effect.Effect<EncryptedValue, OrgClickHouseSettingsEncryptionError> =>
	sealSecret(keyring, clickHouseAccessSecretSlot, ref, plaintext, () =>
		toOrgClickHouseEncryptionError("Failed to encrypt ClickHouse Access client secret"),
	)

const hasStoredAccessSecret = (
	row: Pick<ActiveRow, "accessClientSecretCiphertext" | "accessClientSecretIv" | "accessClientSecretTag">,
): boolean =>
	row.accessClientSecretCiphertext !== null &&
	row.accessClientSecretIv !== null &&
	row.accessClientSecretTag !== null

// Image reference baked into the rendered collector config. Bumping this
// here is the single edit needed to roll customers onto a newer maple-otel
// collector — the generated YAML and the documented `docker run …` command
// both pick it up.
// Stays on the latest PUBLISHED tag: this ref lands verbatim in configs
// customers download and run. Bump only after the release tag's image exists
// on GHCR (the Docker onboarding modal is gated the same way).
const COLLECTOR_IMAGE_REF = "ghcr.io/mapletechlabs/maple/otel-collector-maple:0.2.0"
const COLLECTOR_PASSWORD_ENV = "MAPLE_CLICKHOUSE_PASSWORD"

/**
 * Render a ready-to-run OpenTelemetry Collector YAML for an org's BYO
 * ClickHouse. Returned by the `collectorConfig` endpoint.
 *
 * The org's CH URL/user/database are interpolated. The password is left as
 * a `${env:MAPLE_CLICKHOUSE_PASSWORD}` reference so the rendered file is
 * safe to share over chat / email / version control.
 *
 * Pipeline shape: OTLP receivers → memory_limiter → k8sattributes (best-
 * effort, ignored if RBAC is missing) → batch → maple exporter. Same
 * shape as the maple-otel Helm chart so non-Kubernetes customers get
 * parity with K8s ones.
 */
const renderCollectorYaml = (input: {
	readonly orgId: string
	readonly endpoint: string
	readonly user: string
	readonly database: string
}): string => {
	// Hand-crafted YAML rather than a templating engine so a customer
	// reading this file sees something stable and diffable.
	const lines = [
		"# Generated by Maple — your per-org OpenTelemetry Collector config.",
		`# Run with: docker run -e ${COLLECTOR_PASSWORD_ENV}=$PASS -v ./collector.yaml:/etc/otel/config.yaml -p 4317:4317 -p 4318:4318 ${COLLECTOR_IMAGE_REF}`,
		"",
		"extensions:",
		"  health_check:",
		"    endpoint: 0.0.0.0:13133",
		"",
		"receivers:",
		"  otlp:",
		"    protocols:",
		"      grpc:",
		"        endpoint: 0.0.0.0:4317",
		"      http:",
		"        endpoint: 0.0.0.0:4318",
		"  # Uncomment to monitor local Docker containers (requires running the",
		"  # collector with -v /var/run/docker.sock:/var/run/docker.sock:ro and",
		"  # --user 0:0, and adding docker_stats to the metrics pipeline below).",
		"  # docker_stats:",
		"  #   endpoint: unix:///var/run/docker.sock",
		"  #   collection_interval: 30s",
		"",
		"processors:",
		"  memory_limiter:",
		"    check_interval: 1s",
		"    limit_mib: 3000",
		"    spike_limit_mib: 500",
		"  k8sattributes:",
		"    passthrough: false",
		"    pod_association:",
		"      - sources:",
		"          - from: resource_attribute",
		"            name: k8s.pod.uid",
		"      - sources:",
		"          - from: connection",
		"    extract:",
		"      metadata:",
		"        - k8s.namespace.name",
		"        - k8s.deployment.name",
		"        - k8s.statefulset.name",
		"        - k8s.daemonset.name",
		"        - k8s.cronjob.name",
		"        - k8s.job.name",
		"        - k8s.node.name",
		"        - k8s.pod.name",
		"        - k8s.pod.uid",
		"        - k8s.pod.start_time",
		"  batch:",
		"    send_batch_size: 2000",
		"    timeout: 10s",
		"",
		"exporters:",
		"  maple:",
		`    endpoint: ${quoteYaml(input.endpoint)}`,
		`    database: ${quoteYaml(input.database)}`,
		`    username: ${quoteYaml(input.user)}`,
		`    password: "$\{env:${COLLECTOR_PASSWORD_ENV}}"`,
		`    org_id: ${quoteYaml(input.orgId)}`,
		"    timeout: 30s",
		"    retry_on_failure:",
		"      enabled: true",
		"      initial_interval: 1s",
		"      max_interval: 30s",
		"      max_elapsed_time: 300s",
		"    sending_queue:",
		"      enabled: true",
		"      num_consumers: 8",
		"      queue_size: 10000",
		"",
		"service:",
		"  extensions: [health_check]",
		"  pipelines:",
		"    traces:",
		"      receivers: [otlp]",
		// k8sattributes is harmless when RBAC isn't present (it just no-ops),
		// so leave it in the pipeline by default — customers running on K8s
		// get free enrichment, customers on Docker/bare-metal pay nothing.
		"      processors: [memory_limiter, k8sattributes, batch]",
		"      exporters: [maple]",
		"    logs:",
		"      receivers: [otlp]",
		"      processors: [memory_limiter, k8sattributes, batch]",
		"      exporters: [maple]",
		"    metrics:",
		"      receivers: [otlp]",
		"      processors: [memory_limiter, k8sattributes, batch]",
		"      exporters: [maple]",
		"  telemetry:",
		"    logs:",
		"      level: info",
	]
	return Arr.join(lines, "\n") + "\n"
}

/**
 * Quote a YAML scalar so any `:` / `#` / leading-whitespace doesn't break
 * the serialiser. We always wrap in double quotes for predictability.
 */
const quoteYaml = (value: string): string => `"${Str.replace(/[\\"]/g, "\\$&")(value)}"`

export const normalizeHttpUrl = (raw: string): Effect.Effect<string, OrgClickHouseSettingsValidationError> =>
	validateExternalUrl(raw).pipe(
		Effect.mapError(
			(error) =>
				new OrgClickHouseSettingsValidationError({
					message: error.reason === "invalid_url" ? "ClickHouse URL is invalid" : error.message,
				}),
		),
		Effect.flatMap((url) =>
			url.username.length > 0 || url.password.length > 0
				? Effect.fail(
						new OrgClickHouseSettingsValidationError({
							message:
								"ClickHouse credentials must use the user/password fields, not URL userinfo",
						}),
					)
				: url.search !== "" || url.hash !== ""
					? Effect.fail(
							new OrgClickHouseSettingsValidationError({
								message:
									"Use the bare HTTP interface URL, without query parameters or a fragment.",
							}),
						)
					: Effect.succeed(Str.replace(/\/+$/, "")(Str.trim(raw))),
		),
	)

const CLICKHOUSE_DATABASE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]{0,127}$/

export const validateClickHouseDatabase = (
	raw: string,
): Effect.Effect<string, OrgClickHouseSettingsValidationError> => {
	const dbName = Str.trim(raw)
	if (dbName.length === 0) {
		return Effect.fail(
			new OrgClickHouseSettingsValidationError({
				message: "ClickHouse database is required",
			}),
		)
	}
	if (!CLICKHOUSE_DATABASE_NAME.test(dbName)) {
		return Effect.fail(
			new OrgClickHouseSettingsValidationError({
				message:
					"ClickHouse database name must start with a letter, digit, or underscore and contain only letters, digits, underscores, or hyphens (max 128 characters)",
			}),
		)
	}
	return Effect.succeed(dbName)
}

const isIsoDateTime = (value: number | null | undefined) =>
	value == null ? null : decodeIsoDateTimeStringSync(DateTime.formatIso(DateTime.makeUnsafe(value)))

const decodeStatus = (raw: string | null | undefined): "connected" | "error" | null => {
	if (raw === "connected" || raw === "error") return raw
	return null
}

export interface ClickHouseExecConfig {
	readonly url: string
	readonly user: string
	readonly password: string
	readonly database: string
	readonly headers?: Readonly<Record<string, string>>
}

const buildClickHouseHeaders = (config: ClickHouseExecConfig): Record<string, string> => {
	const headers: Record<string, string> = {
		"Content-Type": "text/plain",
		"X-ClickHouse-User": config.user,
		"X-ClickHouse-Database": config.database,
		...config.headers,
	} satisfies Record<string, string>
	if (config.password.length > 0) {
		headers["X-ClickHouse-Key"] = config.password
	}
	return headers
}

const buildClickHouseUrl = (config: ClickHouseExecConfig): string =>
	// Send the database as a URL parameter as well: ClickHouse Cloud's new
	// analyzer (24.x+) sometimes fails to resolve unqualified table identifiers
	// in materialized view bodies even when the X-ClickHouse-Database header is
	// set, surfacing as `Code: 60. UNKNOWN_TABLE`.
	`${Str.replace(/\/$/, "")(config.url)}/?database=${encodeURIComponent(config.database)}`

// Per-request timeout for ClickHouse HTTP calls. Maple's API runs on Cloudflare
// Workers, whose *outbound* fetch is capped at ~100s — a hung request to an
// unreachable/slow cluster would otherwise resolve to an opaque Cloudflare 524
// (`error code: 524`) only after the full 100s. We abort well before that so the
// failure is fast and the message is actionable. Metadata DDL + the system.*
// introspection queries all respond in well under this.
const CLICKHOUSE_EXEC_TIMEOUT_MS = 20_000

// Retry only transient *infrastructure* failures (gateway/proxy 5xx, dropped
// connections). NOT retried: ClickHouse query/DDL errors (HTTP 500 carries the
// DB::Exception text — retrying a bad statement is pointless), and our own
// request timeouts (statusCode 408 — a 20s hang won't clear on an immediate
// retry; fail fast and let the user retry once the cluster is reachable).
const CLICKHOUSE_RETRY_SCHEDULE = Schedule.max([Schedule.exponential("100 millis", 2.0), Schedule.recurs(2)])

export const isRetryableUpstream = (
	error: OrgClickHouseSettingsUpstreamRejectedError | OrgClickHouseSettingsUpstreamUnavailableError,
): boolean => {
	if (!Schema.is(OrgClickHouseSettingsUpstreamUnavailableError)(error)) return false
	const status = error.statusCode
	if (status === null) return true // network-level failure (reset/refused) — cheap to retry
	// Gateway/proxy codes that are typically transient. 500/501 are excluded:
	// ClickHouse returns 500 for genuine SQL/DDL errors; 408 is our own timeout.
	return status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 529)
}

/**
 * Whether `schemaDiff` should re-stamp the recorded `schema_version` to the
 * current `clickHouseSchemaVersion`. True when the live ClickHouse schema is fully
 * in sync (every diff entry `up_to_date`) yet the stored value is stale.
 *
 * This closes the "stuck not ready" gap: the ingest gateway only routes an org's
 * frames to its own ClickHouse when `schema_version` equals the running version,
 * but a credential re-save preserves the old value and the standalone CLI never
 * writes Maple's application database — so a CLI-applied (or revision-bumped) org whose cluster is actually
 * current would otherwise stay on the managed Tinybird write path forever, with no
 * way to re-stamp because Apply is disabled when there's no diff. The non-empty
 * guard avoids healing off a degenerate empty diff (e.g. a failed schema fetch),
 * where `every` would be vacuously true.
 */
export const shouldHealSchemaVersion = (
	entries: ReadonlyArray<TableDiffEntry>,
	storedSchemaVersion: string | null,
	currentSchemaVersion: string,
): boolean =>
	storedSchemaVersion !== currentSchemaVersion &&
	entries.length > 0 &&
	Arr.every(entries, (entry) => entry.status === "up_to_date")

const describeUpstream5xx = (status: number, message: string): string => {
	// A 52x with the literal `error code: 5xx` body is Cloudflare's synthetic
	// timeout/origin-error page: Maple's Worker fetch to ClickHouse exceeded
	// Cloudflare's ~100s edge timeout because the endpoint didn't respond.
	if (status >= 520 && status <= 529) {
		return (
			`ClickHouse did not respond in time (Cloudflare ${status}). The cluster is unreachable ` +
			`or too slow from Maple's network — check the endpoint's firewall / IP allowlist ` +
			`(Maple's API egresses from Cloudflare and cannot be reliably IP-allowlisted; prefer ` +
			`auth + TLS without source-IP restrictions) and that the cluster is up. Upstream: ${message}`
		)
	}
	return `ClickHouse upstream error (${status}): ${message}`
}

const mapStatusToError = (
	status: number,
	text: string,
): Effect.Effect<
	never,
	OrgClickHouseSettingsUpstreamRejectedError | OrgClickHouseSettingsUpstreamUnavailableError
> => {
	const message = Str.slice(0, 500)(Arr.headNonEmpty(Str.split("\n")(text)))
	if (status === 401 || status === 403) {
		return Effect.fail(
			new OrgClickHouseSettingsUpstreamRejectedError({
				message: `ClickHouse rejected credentials: ${message}`,
				statusCode: status,
			}),
		)
	}
	if (status >= 300 && status < 400) {
		return Effect.fail(
			new OrgClickHouseSettingsUpstreamRejectedError({
				message: `ClickHouse redirect responses are not allowed (${status})`,
				statusCode: status,
			}),
		)
	}
	if (status >= 500) {
		return Effect.fail(
			new OrgClickHouseSettingsUpstreamUnavailableError({
				message: describeUpstream5xx(status, message),
				statusCode: status,
			}),
		)
	}
	return Effect.fail(
		new OrgClickHouseSettingsUpstreamRejectedError({
			message: `ClickHouse rejected statement (${status}): ${message}`,
			statusCode: status,
		}),
	)
}

/** Schema reads and DDL answers are small; a body past this is not ClickHouse's. */
export const CLICKHOUSE_MAX_RESPONSE_BYTES = Num.multiply(Num.multiply(8, 1024), 1024)

const execClickHouseWithClient = (client: HttpClient.HttpClient, config: ClickHouseExecConfig, sql: string) =>
	Effect.gen(function* () {
		const request = HttpClientRequest.post(buildClickHouseUrl(config), {
			headers: buildClickHouseHeaders(config),
		}).pipe(HttpClientRequest.bodyText(sql))
		const response = yield* client
			.execute(request)
			.pipe(Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }))
		const text = yield* readTextWithin(response, CLICKHOUSE_MAX_RESPONSE_BYTES)
		return { status: response.status, text }
	}).pipe(
		// Transport-level failures (DNS, connection reset/refused, body read) →
		// retryable "unreachable" with no status. An oversized body is rejected:
		// retrying would read the same answer again.
		Effect.catchTags({
			"@maple/safe-fetch/ResponseTooLargeError": (error) =>
				Effect.fail(
					new OrgClickHouseSettingsUpstreamRejectedError({
						message: `ClickHouse ${error.message}`,
						statusCode: null,
					}),
				),
			HttpClientError: (error) =>
				Effect.fail(
					new OrgClickHouseSettingsUpstreamUnavailableError({
						message: `Could not reach ClickHouse: ${error.message}`,
						statusCode: null,
					}),
				),
		}),
		Effect.flatMap(
			({
				status,
				text,
			}): Effect.Effect<
				string,
				OrgClickHouseSettingsUpstreamRejectedError | OrgClickHouseSettingsUpstreamUnavailableError
			> => (status >= 200 && status < 300 ? Effect.succeed(text) : mapStatusToError(status, text)),
		),
		// Per-attempt deadline. On timeout the fiber is interrupted — HttpClient
		// passes the abort signal to fetch, so the in-flight request is actually
		// cancelled — and we fail with a 408, excluded from the retry policy, so an
		// unreachable cluster surfaces fast instead of riding Cloudflare's ~100s
		// edge timeout into an opaque 524.
		Effect.timeoutOrElse({
			duration: Duration.millis(CLICKHOUSE_EXEC_TIMEOUT_MS),
			orElse: () =>
				Effect.fail(
					new OrgClickHouseSettingsUpstreamUnavailableError({
						message:
							`Request to ClickHouse timed out after ${Num.divideUnsafe(CLICKHOUSE_EXEC_TIMEOUT_MS, 1000)}s. ` +
							`The cluster is reachable but slow, or unreachable from Maple's network. ` +
							`Maple's API egresses from Cloudflare — if your ClickHouse endpoint has an IP ` +
							`allowlist / firewall it must accept that egress (prefer auth + TLS without ` +
							`source-IP restrictions).`,
						statusCode: 408,
					}),
				),
		}),
		Effect.retry({ schedule: CLICKHOUSE_RETRY_SCHEDULE, while: isRetryableUpstream }),
	)

export const execClickHouse = (config: ClickHouseExecConfig, sql: string) =>
	HttpClient.HttpClient.use((client) => execClickHouseWithClient(client, config, sql))

const decodeTableRow = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ name: Schema.String, engine: Schema.String })),
)
const decodeColumnRow = Schema.decodeUnknownOption(
	Schema.fromJsonString(Schema.Struct({ table: Schema.String, name: Schema.String, type: Schema.String })),
)

const fetchActualSchema = (client: HttpClient.HttpClient, config: ClickHouseExecConfig) =>
	Effect.gen(function* () {
		const dbLit = escapeClickHouseString(config.database)
		// Tables: name + engine. Engine="MaterializedView" → MV; everything else → table.
		const tablesSql = `SELECT name, engine FROM system.tables WHERE database = '${dbLit}' FORMAT JSONEachRow`
		const tablesText = yield* execClickHouseWithClient(client, config, tablesSql)
		const tableRows = parseJsonEachRow(tablesText, decodeTableRow)

		const columnsSql = `SELECT table, name, type FROM system.columns WHERE database = '${dbLit}' FORMAT JSONEachRow`
		const columnsText = yield* execClickHouseWithClient(client, config, columnsSql)
		const columnRows = parseJsonEachRow(columnsText, decodeColumnRow)

		const colsByTable = new Map<string, Array<{ name: string; type: string }>>()
		for (const row of columnRows) {
			const list = colsByTable.get(row.table) ?? []
			list.push({ name: row.name, type: row.type })
			colsByTable.set(row.table, list)
		}

		const result = new Map<string, ActualTable>()
		for (const t of tableRows) {
			result.set(t.name, {
				name: t.name,
				kind: t.engine === "MaterializedView" ? "materialized_view" : "table",
				columns: colsByTable.get(t.name) ?? [],
			})
		}
		return result
	})

// Malformed rows are skipped: the response comes from our own queries against system.* tables.
const parseJsonEachRow = <A>(text: string, decode: (line: string) => Option.Option<A>): ReadonlyArray<A> => {
	const lines = Arr.filter(
		Arr.map(Str.split("\n")(text), (line) => Str.trim(line)),
		(line) => line.length > 0,
	)
	return Arr.flatMap(lines, (line) => Option.toArray(decode(line)))
}

export class OrgClickHouseSettingsService extends Context.Service<
	OrgClickHouseSettingsService,
	OrgClickHouseSettingsServiceApi
>()("@maple/backend/services/OrgClickHouseSettingsService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const dbExecute = makeDbExecute(
			database,
			"OrgClickHouseSettingsService",
			toOrgClickHousePersistenceError,
		)
		const env = yield* Env
		const httpClient = yield* HttpClient.HttpClient
		const autumn = yield* AutumnClient
		const billingCustomers = yield* BillingCustomerResolver
		const runtimeConfig = yield* OrgClickHouseRuntimeConfig
		const keyring = yield* secretKeyringFromEnv(env, toOrgClickHouseEncryptionError)
		// The background schema-apply Workflow, bound only by the api Worker that hosts it.
		// Read optionally so other hosts and tests still construct the service.
		const schemaApplyWorkflow = yield* Effect.serviceOption(SchemaApplyWorkflow)
		// Shared by every caller of the org, so never filed under a caller's cache partition.
		const edgeCache = yield* Effect.map(EdgeCacheService, sharedAcrossPartitions)

		// Memoize the parsed desired-schema snapshot per service instance. The
		// snapshot is static, so we parse it at most once and reuse it.
		const desiredTablesCache = yield* Ref.make<ReadonlyArray<DesiredTable> | null>(null)
		const getDesiredTables = Effect.gen(function* () {
			const cached = yield* Ref.get(desiredTablesCache)
			if (cached) return cached
			const schema = yield* loadClickHouseSchema
			const parsed = schema.parseDesiredTables()
			yield* Ref.set(desiredTablesCache, parsed)
			return parsed
		})

		const requireAdmin = Effect.fn("OrgClickHouseSettingsService.requireAdmin")(function* (
			permissions: Policy.Grants,
		) {
			return yield* Policy.check(
				permissions,
				"warehouse:manage",
				(denial) => new OrgClickHouseSettingsForbiddenError({ message: denial.message }),
			)
		})

		type ByocEntitlement = "entitled" | "not_entitled" | "unknown"

		// Billing that is not configured (self-hosted, local dev) grants all add-ons.
		const checkByocEntitlement = (orgId: OrgId): Effect.Effect<ByocEntitlement> =>
			billingCustomers.customerFor(orgId).pipe(
				Effect.flatMap((customerId) => readCustomerCached(edgeCache, autumn, customerId)),
				Effect.flatMap(({ result }) => ensureOk(result)),
				Effect.map((customer): ByocEntitlement =>
					customerHasFlag(customer, BRING_YOUR_OWN_CLOUD_FEATURE_ID) ? "entitled" : "not_entitled",
				),
				Effect.catchTags({
					"@maple/http/errors/BillingNotConfiguredError": () =>
						Effect.succeed<ByocEntitlement>("entitled"),
					"@maple/http/errors/BillingUpstreamError": (error) =>
						Effect.logWarning("Could not read Bring Your Own Cloud entitlement").pipe(
							Effect.annotateLogs({ orgId, error: error.message }),
							Effect.as<ByocEntitlement>("unknown"),
						),
					"@maple/http/errors/BillingAccountPersistenceError": (error) =>
						Effect.logWarning("Could not read Bring Your Own Cloud entitlement").pipe(
							Effect.annotateLogs({ orgId, error: error.message }),
							Effect.as<ByocEntitlement>("unknown"),
						),
				}),
			)

		const selectActiveRow = Effect.fn("OrgClickHouseSettingsService.selectActiveRow")(function* (
			orgId: OrgId,
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(OrgClickHouseSettings)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			)
			return Option.fromNullishOr(rows[0])
		})

		const requireActiveRow = Effect.fn("OrgClickHouseSettingsService.requireActiveRow")(function* (
			orgId: OrgId,
		) {
			const row = yield* selectActiveRow(orgId)
			if (Option.isSome(row)) return row.value
			return yield* new OrgClickHouseSettingsValidationError({
				message: "BYO ClickHouse is not configured for this org",
			})
		})

		const toResponse = (row: ActiveRow | null | undefined): OrgClickHouseSettingsResponse =>
			new OrgClickHouseSettingsResponse({
				configured: row != null,
				chUrl: row?.chUrl ?? null,
				chUser: row?.chUser ?? null,
				chDatabase: row?.chDatabase ?? null,
				accessClientId: row?.accessClientId ?? null,
				hasAccessClientSecret: row != null && hasStoredAccessSecret(row),
				syncStatus: decodeStatus(row?.syncStatus),
				lastSyncAt: isIsoDateTime(row?.lastSyncAt ?? null),
				lastSyncError: row?.lastSyncError ?? null,
				schemaVersion: row?.schemaVersion ?? null,
			})

		const get = Effect.fn("OrgClickHouseSettingsService.get")(function* (
			orgId: OrgId,
			permissions: Policy.Grants,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			yield* requireAdmin(permissions)
			const row = yield* selectActiveRow(orgId)
			return toResponse(Option.getOrUndefined(row))
		})

		const upsert = Effect.fn("OrgClickHouseSettingsService.upsert")(function* (
			orgId: OrgId,
			userId: UserId,
			permissions: Policy.Grants,
			payload: OrgClickHouseSettingsUpsertRequest,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			yield* Effect.annotateCurrentSpan("tenant.userId", userId)
			yield* requireAdmin(permissions)

			const entitled = yield* checkByocEntitlement(orgId)
			if (entitled === "not_entitled") {
				return yield* new OrgClickHouseSettingsForbiddenError({
					message: "Add the Bring Your Own Cloud add-on to configure your own ClickHouse.",
				})
			}
			if (entitled === "unknown") {
				return yield* new OrgClickHouseSettingsPersistenceError({
					message: "Could not confirm your Bring Your Own Cloud add-on with billing. Try again.",
				})
			}

			const url = yield* normalizeHttpUrl(payload.url)
			const user = Str.trim(payload.user)
			if (user.length === 0) {
				return yield* new OrgClickHouseSettingsValidationError({
					message: "ClickHouse user is required",
				})
			}
			// Reuse stored secrets on blank re-save only when endpoint identifiers are unchanged.
			const existingRow = yield* selectActiveRow(orgId)
			// A saved name from before the allowlist stays valid, so its credentials can still rotate.
			const keepsStoredDatabase =
				Option.isSome(existingRow) && existingRow.value.chDatabase === Str.trim(payload.database)
			const dbName = keepsStoredDatabase
				? Str.trim(payload.database)
				: yield* validateClickHouseDatabase(payload.database)
			const sameEndpoint =
				Option.isSome(existingRow) &&
				existingRow.value.chUrl === url &&
				existingRow.value.chUser === user &&
				existingRow.value.chDatabase === dbName

			let plainPassword = Str.trim(payload.password ?? "")
			if (plainPassword.length === 0 && Option.isSome(existingRow)) {
				if (!sameEndpoint) {
					return yield* new OrgClickHouseSettingsValidationError({
						message: "Password is required when changing the ClickHouse URL, user, or database",
					})
				}
				plainPassword = yield* decryptStoredClickHousePassword(
					keyring,
					existingRow.value.orgId,
					existingRow.value,
				)
			}

			const accessClientId = Str.trim(payload.accessClientId ?? "")
			let plainAccessSecret = Str.trim(payload.accessClientSecret ?? "")
			if (accessClientId.length === 0 && plainAccessSecret.length > 0) {
				return yield* new OrgClickHouseSettingsValidationError({
					message: "Access client ID is required when setting an Access client secret",
				})
			}
			if (accessClientId.length > 0 && plainAccessSecret.length === 0) {
				if (
					Option.isSome(existingRow) &&
					sameEndpoint &&
					existingRow.value.accessClientId === accessClientId &&
					hasStoredAccessSecret(existingRow.value)
				) {
					plainAccessSecret = yield* decryptStoredClickHouseAccessSecret(
						keyring,
						existingRow.value.orgId,
						existingRow.value,
					)
				} else {
					return yield* new OrgClickHouseSettingsValidationError({
						message:
							"Access client secret is required when setting or changing the Access client ID or endpoint",
					})
				}
			}

			const hasAccessCredentials = accessClientId.length > 0 && plainAccessSecret.length > 0
			yield* validateClickHouseCredentialTransport(url, plainPassword, hasAccessCredentials)

			const accessHeaders = resolveClickHouseAccessHeaders(
				hasAccessCredentials ? { accessClientId, accessClientSecret: plainAccessSecret } : {},
				env,
				url,
			)

			// Validate connectivity with SELECT 1 before saving; DDL runs separately.
			yield* execClickHouseWithClient(
				httpClient,
				{
					url,
					user,
					password: plainPassword,
					database: dbName,
					...(accessHeaders !== undefined ? { headers: accessHeaders } : undefined),
				},
				"SELECT 1",
			)

			const encryptedPassword =
				plainPassword.length > 0
					? yield* encryptToken(keyring, { orgId, chUrl: url }, plainPassword)
					: null
			const encryptedAccessSecret = hasAccessCredentials
				? yield* encryptAccessSecret(keyring, { orgId, chUrl: url }, plainAccessSecret)
				: null

			const now = yield* Clock.currentTimeMillis
			yield* dbExecute((db) =>
				db.run(
					PG.insertInto(OrgClickHouseSettings)
						.values({
							orgId,
							chUrl: url,
							chUser: user,
							chPasswordCiphertext: encryptedPassword?.ciphertext ?? null,
							chPasswordIv: encryptedPassword?.iv ?? null,
							chPasswordTag: encryptedPassword?.tag ?? null,
							chDatabase: dbName,
							accessClientId: hasAccessCredentials ? accessClientId : null,
							accessClientSecretCiphertext: encryptedAccessSecret?.ciphertext ?? null,
							accessClientSecretIv: encryptedAccessSecret?.iv ?? null,
							accessClientSecretTag: encryptedAccessSecret?.tag ?? null,
							syncStatus: "connected",
							lastSyncAt: now,
							lastSyncError: null,
							// Preserve schemaVersion across credential re-saves.
							schemaVersion: Option.isSome(existingRow)
								? existingRow.value.schemaVersion
								: null,
							createdAt: Option.isSome(existingRow) ? existingRow.value.createdAt : now,
							updatedAt: now,
							createdBy: Option.isSome(existingRow) ? existingRow.value.createdBy : userId,
							updatedBy: userId,
						})
						.onConflictDoUpdate({
							target: ["orgId"],
							set: {
								chUrl: url,
								chUser: user,
								chPasswordCiphertext: encryptedPassword?.ciphertext ?? null,
								chPasswordIv: encryptedPassword?.iv ?? null,
								chPasswordTag: encryptedPassword?.tag ?? null,
								chDatabase: dbName,
								accessClientId: hasAccessCredentials ? accessClientId : null,
								accessClientSecretCiphertext: encryptedAccessSecret?.ciphertext ?? null,
								accessClientSecretIv: encryptedAccessSecret?.iv ?? null,
								accessClientSecretTag: encryptedAccessSecret?.tag ?? null,
								syncStatus: "connected",
								lastSyncAt: now,
								lastSyncError: null,
								updatedAt: now,
								updatedBy: userId,
							},
						}),
				),
			)

			yield* runtimeConfig.invalidateRuntimeConfig(orgId)
			const refreshed = yield* selectActiveRow(orgId)
			return toResponse(Option.getOrUndefined(refreshed))
		})

		const deleteSettings = Effect.fn("OrgClickHouseSettingsService.delete")(function* (
			orgId: OrgId,
			permissions: Policy.Grants,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			yield* requireAdmin(permissions)
			yield* dbExecute((db) =>
				db.run(PG.deleteFrom(OrgClickHouseSettings).where(($) => [$.orgId.eq(orgId)])),
			)
			yield* runtimeConfig.invalidateRuntimeConfig(orgId)
			return new OrgClickHouseSettingsDeleteResponse({ configured: false })
		})

		const loadConfigForRow = (row: ActiveRow) =>
			Effect.gen(function* () {
				const password = yield* decryptStoredClickHousePassword(keyring, row.orgId, row)
				const accessClientSecret = yield* decryptStoredClickHouseAccessSecret(keyring, row.orgId, row)
				const hasAccessCredentials =
					(row.accessClientId ?? "").length > 0 && accessClientSecret.length > 0
				yield* validateClickHouseCredentialTransport(row.chUrl, password, hasAccessCredentials)
				const accessHeaders = resolveClickHouseAccessHeaders(
					hasAccessCredentials ? { accessClientId: row.accessClientId, accessClientSecret } : {},
					env,
					row.chUrl,
				)
				return {
					url: row.chUrl,
					user: row.chUser,
					password,
					database: row.chDatabase,
					...(accessHeaders !== undefined ? { headers: accessHeaders } : undefined),
				}
			})

		const schemaDiff = Effect.fn("OrgClickHouseSettingsService.schemaDiff")(function* (
			orgId: OrgId,
			permissions: Policy.Grants,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			yield* requireAdmin(permissions)
			const row = yield* requireActiveRow(orgId)
			const config = yield* loadConfigForRow(row)
			const actual = yield* fetchActualSchema(httpClient, config)
			const { computeSchemaDiff, clickHouseSchemaVersion } = yield* loadClickHouseSchema
			const entries = computeSchemaDiff({ tables: yield* getDesiredTables }, actual)

			// Self-heal the recorded schema version. The ingest gateway only routes an
			// org's frames directly to its ClickHouse when the stored `schema_version`
			// equals the running `clickHouseSchemaVersion`. But a credential re-save
			// *preserves* the old value and the standalone CLI never writes Maple's database, so an org
			// whose CH is already in sync can be stuck "not ready" forever — with no way to
			// re-stamp, because the Apply action is disabled when there is no diff. When the
			// live schema matches what we expect, record the current schema version so the
			// read (dashboard) and write (gateway) paths agree on routing to ClickHouse
			// instead of silently splitting writes to Tinybird.
			let appliedSchemaVersion = row.schemaVersion ?? null
			if (shouldHealSchemaVersion(entries, row.schemaVersion ?? null, clickHouseSchemaVersion)) {
				const now = yield* Clock.currentTimeMillis
				yield* dbExecute((db) =>
					db.run(
						PG.update(OrgClickHouseSettings)
							.set({
								schemaVersion: clickHouseSchemaVersion,
								syncStatus: "connected",
								lastSyncAt: now,
								lastSyncError: null,
								updatedAt: now,
							})
							.where(($) => [$.orgId.eq(orgId)]),
					),
				)
				yield* runtimeConfig.invalidateRuntimeConfig(orgId)
				appliedSchemaVersion = clickHouseSchemaVersion
				yield* Effect.annotateCurrentSpan("maple.clickhouse.schema_version_healed", true)
				yield* Effect.logInfo("Self-healed ClickHouse schema_version to current version").pipe(
					Effect.annotateLogs({
						orgId,
						previousSchemaVersion: row.schemaVersion ?? "(none)",
						schemaVersion: clickHouseSchemaVersion,
					}),
				)
			}

			return new OrgClickHouseSchemaDiffResponse({
				expectedSchemaVersion: clickHouseSchemaVersion,
				appliedSchemaVersion,
				entries,
			})
		})

		const { applySchema, applySchemaStatus } = makeSchemaApplication({
			database,
			dbExecute,
			requireAdmin,
			requireActiveRow,
			schemaApplyWorkflow,
		})

		const collectorConfig = Effect.fn("OrgClickHouseSettingsService.collectorConfig")(function* (
			orgId: OrgId,
			permissions: Policy.Grants,
		) {
			yield* Effect.annotateCurrentSpan("orgId", orgId)
			yield* requireAdmin(permissions)
			const row = yield* requireActiveRow(orgId)
			const password = yield* decryptStoredClickHousePassword(keyring, row.orgId, row)
			yield* validateClickHouseCredentialTransport(row.chUrl, password)
			const yaml = renderCollectorYaml({
				orgId,
				endpoint: row.chUrl,
				user: row.chUser,
				database: row.chDatabase,
			})
			return new OrgClickHouseCollectorConfigResponse({
				yaml,
				image: COLLECTOR_IMAGE_REF,
				passwordEnvVar: COLLECTOR_PASSWORD_ENV,
			})
		})

		return {
			get,
			upsert,
			delete: deleteSettings,
			schemaDiff,
			applySchema,
			applySchemaStatus,
			collectorConfig,
		} satisfies OrgClickHouseSettingsServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(
			Layer.mergeAll(
				OrgClickHouseRuntimeConfig.layer,
				AutumnClient.layer,
				BillingCustomerResolver.layer,
			),
		),
		Layer.provide(FetchHttpClient.layer),
	)
}
