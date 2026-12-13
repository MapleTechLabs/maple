import { floor } from "@maple/math"
import { afterEach, assert, beforeAll, describe, it } from "@effect/vitest"
import { nth } from "@maple/backend/testing/nth"
import {
	ConfigProvider,
	Effect,
	Exit,
	Fiber,
	Layer,
	Logger,
	References,
	Schema,
	Tracer,
	Array as Arr,
	Record as Rec,
	String as Str,
	DateTime,
	Option,
} from "effect"
import { TestClock } from "effect/testing"
import { FetchHttpClient, HttpClient } from "effect/http"
import { GCP_ASSET_TYPES, GCP_METRIC_GROUPS } from "@maple/domain/gcp-metrics"
import { EnvTestLive } from "@maple/backend/testing/env-test-support"
import {
	cleanupTestDbs,
	createTestDb,
	executeSql,
	insertTestSource,
	queryFirstRow,
	type TestDb,
} from "@maple/backend/testing/test-pglite"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { publicSourceId } from "@maple/backend/services/integrations/integration-sources"
import { SourceId } from "@maple/primitives"
import type { OtlpMetricsPayload } from "./cloudflare-analytics/otlp"
import { GcpMetricsService, MAX_PAGES_PER_METRIC, MAX_RESOURCE_PAGES, nextWindow } from "./GcpMetricsService"

const minute = 60_000
const now = Date.UTC(2026, 9, 8, 12, 30, 30)
/** Five minutes behind `now`, on a minute boundary. */
const horizon = Date.UTC(2026, 9, 8, 12, 25, 0)
const METRIC_COUNT = Arr.reduce(GCP_METRIC_GROUPS, 0, (sum, group) => sum + group.metrics.length)
/** Queries of a poll in which no statement ranks: Query Insights reads only its ranking metric. */
const QUERY_COUNT =
	METRIC_COUNT -
	Arr.reduce(
		GCP_METRIC_GROUPS,
		0,
		(sum, group) => sum + (group.top === undefined ? 0 : group.metrics.length - 1),
	)

describe("nextWindow", () => {
	it("starts an hour back on a fresh connector and ends five minutes behind now", () => {
		assert.deepStrictEqual(nextWindow(null, now), { startMs: horizon - 60 * minute, endMs: horizon })
	})

	it("continues from the watermark, and is null once caught up", () => {
		const watermark = horizon - 5 * minute
		assert.deepStrictEqual(nextWindow(watermark, now), { startMs: watermark, endMs: horizon })
		assert.isNull(nextWindow(horizon, now))
	})

	it("never reaches back more than an hour: a long pause is skipped, not replayed", () => {
		const watermark = horizon - 48 * 60 * minute
		assert.deepStrictEqual(nextWindow(watermark, now), {
			startMs: horizon - 60 * minute,
			endMs: horizon,
		})
	})
})

const MAPLE_ACCOUNT = "collector@maple-prod.iam.gserviceaccount.com"
const MAPLE_TOKEN = "ya29.maple-own-token"
const READER_TOKEN = "ya29.customer-reader-token"
const CONNECTOR_A = "018f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"
const CONNECTOR_B = "028f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"
const READER_A = "maple-018f2b3c4d5e4f708192a3b4@acme-prod.iam.gserviceaccount.com"
const REQUEST_COUNT = "run.googleapis.com/request_count"

let encodedKey = ""
let privateKeyBody = ""
let publicKey: CryptoKey

beforeAll(async () => {
	const pair = await crypto.subtle.generateKey(
		{
			name: "RSASSA-PKCS1-v1_5",
			modulusLength: 2048,
			publicExponent: new Uint8Array([1, 0, 1]),
			hash: "SHA-256",
		},
		true,
		["sign", "verify"],
	)
	publicKey = pair.publicKey
	privateKeyBody = Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64")
	const lines = Arr.join(Option.getOrThrow(Str.match(/.{1,64}/g)(privateKeyBody)), "\n")
	encodedKey = Buffer.from(
		JSON.stringify({
			type: "service_account",
			private_key_id: "key-1",
			private_key: `-----BEGIN PRIVATE KEY-----\n${lines}\n-----END PRIVATE KEY-----\n`,
			client_email: MAPLE_ACCOUNT,
		}),
	).toString("base64")
})

const trackedDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(trackedDbs))

interface ScopedCall {
	/** `projects/<id>`, `folders/<number>` or `organizations/<number>`. */
	readonly scope: string
	readonly params: URLSearchParams
	readonly authorization: string | null
	/** `x-goog-user-project`: the project whose quota the call uses. */
	readonly quotaProject: string | null
}

interface MonitoringCall extends ScopedCall {
	readonly metricType: string
}

interface Calls {
	readonly oauth: Array<string>
	readonly impersonate: Array<{
		readonly account: string
		readonly authorization: string | null
		readonly quotaProject: string | null
		readonly body: unknown
	}>
	readonly monitoring: Array<MonitoringCall>
	/** `searchAllResources`. */
	readonly assets: Array<ScopedCall>
	/** `assets.list` of the Cloud SQL instances. */
	readonly instances: Array<ScopedCall>
	readonly ingest: Array<{ readonly authorization: string | null; readonly body: string }>
}

interface StubOptions {
	readonly oauth?: () => Response
	/** Answer for one impersonation; undefined grants a token. */
	readonly impersonate?: (account: string) => Response | undefined
	/** Answer for one `timeSeries.list` call; undefined answers "no series". */
	readonly monitoring?: (call: MonitoringCall) => Response | Promise<Response | undefined> | undefined
	/** Answer for one `searchAllResources` call; undefined answers "no resources". */
	readonly assets?: (call: ScopedCall) => Response | undefined
	/** Answer for one `assets.list` call; undefined answers "no instances". */
	readonly instances?: (call: ScopedCall) => Response | undefined
	readonly ingestStatus?: number | (() => number)
}

const json = (body: unknown, status = 200) =>
	new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })

const googleError = (status: number, code: string, details?: ReadonlyArray<unknown>) =>
	json(
		{
			error: {
				code: status,
				status: code,
				message: `details that must not be stored: ${code}`,
				...(details === undefined ? undefined : { details }),
			},
		},
		status,
	)

/** Google's machine-readable cause of a refusal, as `error.details` carries it. */
const errorInfo = (reason: string) => ({
	"@type": "type.googleapis.com/google.rpc.ErrorInfo",
	reason,
	domain: "googleapis.com",
	metadata: { consumer: "projects/123456789012", service: "monitoring.googleapis.com" },
})

// What Cloud Monitoring answered for a host project without billing on 2026-10-08, with the
// project number replaced: the cause is in the text only.
const NO_BILLING_ANSWER = {
	error: {
		code: 403,
		message:
			"This API method requires billing to be enabled. Please enable billing on project #123456789012 by visiting https://console.developers.google.com/billing/enable?project=123456789012 then retry. If you enabled billing for this project recently, wait a few minutes for the action to propagate to our systems and retry.",
		status: "PERMISSION_DENIED",
	},
}

// What a connection shows, for the project connector `acme-prod`.
const READ_DENIED =
	"Google denied Maple's read of project acme-prod: the read-only roles are missing. Grant them with the setup script, the console steps or your Terraform. A new grant can take a few minutes. (Cloud Monitoring returned 403 PERMISSION_DENIED)"
const CANNOT_SIGN_IN =
	"Maple can't sign in as this connection's read-only service account yet. Google needs a few minutes to accept a new grant, and Maple retries every 5 minutes. If this stays, the account does not exist, or the grant to Maple is missing or blocked by an organization policy: finish the read-only account steps of a manual setup, or run the setup script again. (IAM Credentials returned 403 PERMISSION_DENIED)"
const NO_BILLING =
	"The project acme-prod has no active billing account, and Cloud Monitoring only answers for projects that have one. Link one: https://console.cloud.google.com/billing/linkedaccount?project=acme-prod Maple retries every 5 minutes. (Cloud Monitoring returned 403 PERMISSION_DENIED, BILLING_DISABLED)"
const queriesFailed = (failed: number, type: string, answer: string) =>
	`${failed} of ${METRIC_COUNT} metric queries failed, first ${type}. The rest were stored. Maple retries in 5 minutes. (Cloud Monitoring returned ${answer})`

/** One Cloud Run series with two points inside the first poll's window. */
const requestCountSeries = (projectId = "acme-prod") => ({
	timeSeries: [
		{
			metric: { type: REQUEST_COUNT, labels: { response_code_class: "2xx" } },
			resource: {
				type: "cloud_run_revision",
				labels: { project_id: projectId, service_name: "checkout", location: "europe-west4" },
			},
			metricKind: "DELTA",
			valueType: "INT64",
			points: [
				{
					interval: { startTime: "2026-10-08T12:23:00Z", endTime: "2026-10-08T12:24:00Z" },
					value: { int64Value: "12" },
				},
				{
					interval: { startTime: "2026-10-08T12:22:00Z", endTime: "2026-10-08T12:23:00Z" },
					value: { int64Value: "30" },
				},
			],
		},
	],
})

const PER_QUERY = "cloudsql.googleapis.com/database/postgresql/insights/perquery"

/**
 * Query Insights' per-statement series of one type, one point over the first poll's window:
 * `[instance, query hash, value]`. Latencies are a distribution of that many calls under 1 ms.
 */
const statementSeries = (
	metricType: string,
	statements: ReadonlyArray<readonly [instance: string, hash: string, value: number]>,
) => ({
	timeSeries: Arr.map(statements, ([instance, hash, value]) => ({
		metric: {
			type: metricType,
			labels: {
				query_hash: hash,
				...(Str.endsWith("/execution_time")(metricType) && { querystring: `select ${hash}` }),
			},
		},
		resource: {
			type: "cloudsql_instance_database",
			labels: {
				project_id: "acme-prod",
				resource_id: `acme-prod:${instance}`,
				location: "us-central1",
			},
		},
		points: [
			{
				interval: { startTime: "2026-10-08T11:25:00Z", endTime: "2026-10-08T12:25:00Z" },
				value: Str.endsWith("/latencies")(metricType)
					? {
							distributionValue: {
								count: String(value),
								bucketOptions: { linearBuckets: { numFiniteBuckets: 1, width: 1_000 } },
								bucketCounts: ["0", String(value), "0"],
							},
						}
					: { int64Value: String(value) },
			},
		],
	})),
})

/** Every data point a tick shipped: its metric, point attributes and value. */
const shippedPoints = (calls: Calls) =>
	Arr.flatMap(calls.ingest, (request) => {
		const payload: OtlpMetricsPayload = JSON.parse(request.body)
		return Arr.flatMap(payload.resourceMetrics, (resource) =>
			Arr.flatMap(resource.scopeMetrics, (scope) =>
				Arr.flatMap(scope.metrics, (metric) =>
					Arr.map(
						[...(metric.sum?.dataPoints ?? []), ...(metric.gauge?.dataPoints ?? [])],
						(point) => ({
							metric: metric.name,
							attributes: Rec.fromEntries(
								Arr.map(point.attributes, (attribute) => [
									attribute.key,
									attribute.value.stringValue,
								]),
							),
							value: point.asDouble,
						}),
					),
				),
			),
		)
	})

const onlyRequestCount = (call: MonitoringCall) =>
	call.metricType === REQUEST_COUNT ? json(requestCountSeries()) : undefined

const runService = (name: string, projectId = "acme-prod") => ({
	name: `//run.googleapis.com/projects/${projectId}/locations/europe-west4/services/${name}`,
	assetType: "run.googleapis.com/Service",
	displayName: name,
	location: "europe-west4",
	labels: { team: "payments" },
	createTime: "2026-01-02T03:04:05Z",
	updateTime: "2026-10-01T00:00:00Z",
})

const project = (projectId: string, number: string) => ({
	name: `//cloudresourcemanager.googleapis.com/projects/${number}`,
	assetType: "cloudresourcemanager.googleapis.com/Project",
	displayName: projectId,
	state: "ACTIVE",
	additionalAttributes: { projectId },
})

const stubFetch = (calls: Calls, options: StubOptions = {}) =>
	(async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(
			typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url,
		)
		const headers = new Headers(init?.headers)
		const authorization = headers.get("authorization")
		const quotaProject = headers.get("x-goog-user-project")
		const body = await new Response(init?.body ?? null).text()
		if (url.host === "oauth2.googleapis.com") {
			calls.oauth.push(new URLSearchParams(body).get("assertion") ?? "")
			return options.oauth?.() ?? json({ access_token: MAPLE_TOKEN, expires_in: 600 })
		}
		if (url.host === "iamcredentials.googleapis.com") {
			const account = decodeURIComponent(
				Str.replace(
					":generateAccessToken",
					"",
				)(Str.replace("/v1/projects/-/serviceAccounts/", "")(url.pathname)),
			)
			calls.impersonate.push({ account, authorization, quotaProject, body: JSON.parse(body) })
			return options.impersonate?.(account) ?? json({ accessToken: READER_TOKEN })
		}
		if (url.host === "monitoring.googleapis.com") {
			const filter = url.searchParams.get("filter") ?? ""
			const call = {
				scope: Str.replace("/timeSeries", "")(Str.replace("/v3/", "")(url.pathname)),
				metricType: /metric\.type = "([^"]+)"/.exec(filter)?.[1] ?? "",
				params: url.searchParams,
				authorization,
				quotaProject,
			}
			calls.monitoring.push(call)
			return (await options.monitoring?.(call)) ?? json({})
		}
		if (url.host === "cloudasset.googleapis.com") {
			const call = {
				scope: Str.replace(
					/(:searchAllResources|\/assets)$/,
					"",
				)(Str.replace("/v1/", "")(url.pathname)),
				params: url.searchParams,
				authorization,
				quotaProject,
			}
			if (Str.endsWith("/assets")(url.pathname)) {
				calls.instances.push(call)
				return options.instances?.(call) ?? json({})
			}
			calls.assets.push(call)
			return options.assets?.(call) ?? json({})
		}
		if (url.host === "ingest.test") {
			calls.ingest.push({ authorization, body })
			const status = options.ingestStatus
			return json({}, (typeof status === "function" ? status() : status) ?? 200)
		}
		throw new Error(`unexpected request to ${url.host}`)
	}) as typeof fetch

const makeCalls = (): Calls => ({
	oauth: [],
	impersonate: [],
	monitoring: [],
	assets: [],
	instances: [],
	ingest: [],
})

/** Everything a tick logs or traces, as one string to search for secrets. */
const makeRecorder = () => {
	const spans: Array<Tracer.NativeSpan> = []
	const logs: Array<string> = []
	const tracer = Tracer.make({
		span(options) {
			const span = new Tracer.NativeSpan(options)
			spans.push(span)
			return span
		},
	})
	const logger = Logger.make(({ fiber, message }) => {
		logs.push(JSON.stringify([message, fiber.getRef(References.CurrentLogAnnotations)]))
	})
	/** Spans that ended in a failure: what an exporter would report as an error. */
	const failedSpans = () =>
		Arr.flatMap(spans, (span) =>
			span.status._tag === "Ended" && Exit.isFailure(span.status.exit)
				? [`${span.name}: ${String(span.status.exit.cause)}`]
				: [],
		)
	return {
		tracer,
		logger,
		failedSpans,
		text: () =>
			JSON.stringify([
				logs,
				Arr.map(spans, (span) => [span.name, [...span.attributes], span.events]),
				failedSpans(),
			]),
	}
}

const run = <A, E>(
	testDb: TestDb,
	stub: typeof fetch,
	effect: Effect.Effect<A, E, GcpMetricsService>,
	options: { readonly key?: string | null; readonly recorder?: ReturnType<typeof makeRecorder> } = {},
) => {
	const key = options.key === undefined ? encodedKey : options.key
	const recorder = options.recorder ?? makeRecorder()
	return Effect.gen(function* () {
		yield* TestClock.setTime(now)
		return yield* effect
	}).pipe(
		Effect.provideService(FetchHttpClient.Fetch, stub),
		Effect.provide(
			Layer.effect(GcpMetricsService, GcpMetricsService.make).pipe(
				Layer.provide(Layer.mergeAll(FetchHttpClient.layer, OrgIngestKeysService.layer)),
				Layer.provide(Layer.succeed(FetchHttpClient.Fetch, stub)),
				Layer.provide(testDb.layer),
				Layer.provide(EnvTestLive),
				Layer.provide(
					ConfigProvider.layer(
						ConfigProvider.fromUnknown({
							PORT: "3472",
							TINYBIRD_HOST: "https://api.tinybird.co",
							TINYBIRD_TOKEN: "test-token",
							MAPLE_AUTH_MODE: "self_hosted",
							MAPLE_ROOT_PASSWORD: "test-root-password",
							MAPLE_DEFAULT_ORG_ID: "default",
							MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 9).toString("base64"),
							MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
							MAPLE_INGEST_PUBLIC_URL: "https://ingest.test",
							...(key === null ? undefined : { MAPLE_GCP_SERVICE_ACCOUNT_KEY: key }),
						}),
					),
				),
			),
		),
		Effect.provideService(Tracer.Tracer, recorder.tracer),
		Effect.provideService(Logger.CurrentLoggers, new Set([recorder.logger])),
		// Header capture is opt-in; record every header so the credential checks see them.
		Effect.provideService(HttpClient.TracerHeaderFilter, () => true),
	)
}

const insertConnector = (
	testDb: TestDb,
	id: string,
	options: {
		readonly orgId?: string
		/** The host project, and the scope unless `scope` says otherwise. */
		readonly projectId?: string
		readonly scope?: readonly [type: "folder" | "organization", id: string]
		readonly metricsEnabled?: boolean
	} = {},
) => {
	const projectId = options.projectId ?? "acme-prod"
	const [scopeType, scopeId] = options.scope ?? ["project", projectId]
	const orgId = options.orgId ?? "org_gcp"
	// With its source, as GcpConnectorService.create writes it.
	return Effect.promise(async () => {
		const sourceId = await insertTestSource(testDb, {
			orgId,
			platform: "gcp",
			name: `Google Cloud ${scopeId}`,
		})
		await executeSql(
			testDb,
			`INSERT INTO gcp_connectors
			   (id, org_id, scope_type, scope_id, project_id, secret_ciphertext, secret_iv, secret_tag,
			    secret_hash, metrics_enabled, created_by, created_at, updated_at, source_id)
			 VALUES ($1, $2, $3, $4, $5, 'c', 'i', 't', $1, $6, 'user_1', now(), now(), $7)`,
			[id, orgId, scopeType, scopeId, projectId, options.metricsEnabled ?? true, sourceId],
		)
	})
}

interface PollState {
	readonly metrics_watermark_at: Date | null
	readonly last_metrics_received_at: Date | null
	readonly last_metrics_error: string | null
	readonly metrics_lease_until: Date | null
	readonly metrics_hold_until: Date | null
	readonly resources_synced_at: Date | null
	readonly last_resources_error: string | null
	readonly applied_metrics_enabled: boolean | null
}

const pollState = (testDb: TestDb, id: string) =>
	Effect.promise(() =>
		queryFirstRow<PollState>(
			testDb,
			`SELECT metrics_watermark_at, last_metrics_received_at, last_metrics_error, metrics_lease_until,
			        metrics_hold_until, resources_synced_at, last_resources_error, applied_metrics_enabled
			 FROM gcp_connectors WHERE id = $1`,
			[id],
		),
	).pipe(Effect.map((row) => row!))

interface SourcePollState {
	readonly last_poll_at: Date | null
	readonly last_poll_ok_at: Date | null
	readonly last_poll_error: string | null
	readonly disconnected_at: Date | null
}

/** The poll state on the connector's source, which its health reads. */
const sourcePollState = (testDb: TestDb, id: string) =>
	Effect.promise(() =>
		queryFirstRow<SourcePollState>(
			testDb,
			`SELECT s.last_poll_at, s.last_poll_ok_at, s.last_poll_error, s.disconnected_at
			 FROM sources s JOIN gcp_connectors c ON c.source_id = s.id WHERE c.id = $1`,
			[id],
		),
	).pipe(Effect.map((row) => row!))

/** The connector's inventory as `asset type -> display name` pairs, in name order. */
const inventory = (testDb: TestDb, id: string) =>
	Effect.promise(() =>
		queryFirstRow<{ readonly resources: ReadonlyArray<ReadonlyArray<string>> | null }>(
			testDb,
			`SELECT json_agg(json_build_array(project_id, asset_type, display_name) ORDER BY name) AS resources
			 FROM gcp_resources WHERE connector_id = $1`,
			[id],
		),
	).pipe(Effect.map((row) => row?.resources ?? []))

const pollAll = GcpMetricsService.use((gcp) => gcp.pollAll)

const decodeJwtPart = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString("utf8"))

describe("GcpMetricsService", () => {
	it.effect("signs in as Maple, impersonates the connector's reader and ships its metrics", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const recorder = makeRecorder()
		return run(
			testDb,
			stubFetch(calls, { monitoring: onlyRequestCount }),
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				const summary = yield* pollAll
				assert.deepInclude(summary, { polled: 1, deferred: 0, rowsIngested: 2, failures: 0 })

				// The assertion is an RS256 JWT from Maple's account, valid for ten minutes.
				assert.lengthOf(calls.oauth, 1)
				const [header, claims, signature] = Str.split(".")(nth(calls.oauth, 0)) as [
					string,
					string,
					string,
				]
				assert.deepStrictEqual(decodeJwtPart(header), { alg: "RS256", typ: "JWT", kid: "key-1" })
				assert.deepStrictEqual(decodeJwtPart(claims), {
					iss: MAPLE_ACCOUNT,
					scope: "https://www.googleapis.com/auth/iam",
					aud: "https://oauth2.googleapis.com/token",
					iat: floor(now / 1000),
					exp: floor(now / 1000) + 600,
				})
				assert.isTrue(
					yield* Effect.promise(() =>
						crypto.subtle.verify(
							"RSASSA-PKCS1-v1_5",
							publicKey,
							Buffer.from(signature, "base64url"),
							new TextEncoder().encode(`${header}.${claims}`),
						),
					),
				)

				// Impersonation runs on Maple's own quota; everything read as the reader on its project's.
				assert.deepStrictEqual(calls.impersonate, [
					{
						account: READER_A,
						authorization: `Bearer ${MAPLE_TOKEN}`,
						quotaProject: null,
						body: {
							scope: ["https://www.googleapis.com/auth/cloud-platform"],
							lifetime: "600s",
						},
					},
				])

				assert.lengthOf(calls.monitoring, QUERY_COUNT)
				assert.isTrue(
					Arr.every(
						calls.monitoring,
						(call) =>
							call.scope === "projects/acme-prod" &&
							call.authorization === `Bearer ${READER_TOKEN}` &&
							call.quotaProject === "acme-prod",
					),
				)
				const query = Option.getOrThrow(
					Arr.findFirst(calls.monitoring, (call) => call.metricType === REQUEST_COUNT),
				)
				assert.includeDeepMembers(
					[...query.params],
					[
						[
							"filter",
							`metric.type = "${REQUEST_COUNT}" AND resource.type = "cloud_run_revision"`,
						],
						["interval.startTime", "2026-10-08T11:25:00.000Z"],
						["interval.endTime", "2026-10-08T12:25:00.000Z"],
						["aggregation.alignmentPeriod", "60s"],
						["aggregation.perSeriesAligner", "ALIGN_DELTA"],
						["aggregation.crossSeriesReducer", "REDUCE_SUM"],
						["aggregation.groupByFields", "resource.label.project_id"],
						["aggregation.groupByFields", "resource.label.service_name"],
						["aggregation.groupByFields", "resource.label.location"],
						["aggregation.groupByFields", "metric.label.response_code_class"],
					],
				)
				// The Compute Engine instance name is a metric label: grouped on, for the resource.
				const network = Option.getOrThrow(
					Arr.findFirst(
						calls.monitoring,
						(call) =>
							call.metricType === "compute.googleapis.com/instance/network/sent_bytes_count",
					),
				)
				assert.include(
					network.params.getAll("aggregation.groupByFields"),
					"metric.label.instance_name",
				)

				assert.lengthOf(calls.ingest, 1)
				assert.match(nth(calls.ingest, 0).authorization ?? "", /^Bearer maple_pk_/)
				const payload = JSON.parse(nth(calls.ingest, 0).body)
				const resource = payload.resourceMetrics[0]
				const attributes = Rec.fromEntries(
					resource.resource.attributes.map(
						(attribute: { key: string; value: { stringValue: string } }) => [
							attribute.key,
							attribute.value.stringValue,
						],
					),
				)
				assert.deepInclude(attributes, {
					"service.name": "checkout",
					"cloud.provider": "gcp",
					"cloud.account.id": "acme-prod",
				})
				// The connector's pull source rides on every resource.
				const source = yield* Effect.promise(() =>
					queryFirstRow<{ id: string }>(
						testDb,
						`SELECT source_id AS id FROM gcp_connectors WHERE id = '${CONNECTOR_A}'`,
					),
				)
				assert.strictEqual(
					attributes.maple_source_id,
					publicSourceId(Schema.decodeSync(SourceId)(source!.id)),
				)
				const metric = resource.scopeMetrics[0].metrics[0]
				assert.strictEqual(metric.name, "gcp.cloud_run.requests")
				assert.strictEqual(metric.sum.aggregationTemporality, 1)
				assert.deepStrictEqual(
					metric.sum.dataPoints.map((point: { asDouble: number }) => point.asDouble),
					[12, 30],
				)

				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(state.metrics_watermark_at?.getTime(), horizon)
				assert.strictEqual(state.last_metrics_received_at?.getTime(), now)
				assert.isNull(state.last_metrics_error)
				// No setup run reported it: the read confirms the read-only account.
				assert.isTrue(state.applied_metrics_enabled)

				// No credential in anything the tick logged or traced.
				const recorded = recorder.text()
				assert.include(recorded, "GcpMetricsService.pollConnector")
				// The HTTP client's spans are in there, with the Authorization header redacted.
				assert.include(recorded, "iamcredentials.googleapis.com")
				assert.include(recorded, '["http.request.header.authorization","<redacted>"]')
				for (const secret of [
					MAPLE_TOKEN,
					READER_TOKEN,
					Str.slice(0, 40)(privateKeyBody),
					signature,
				]) {
					assert.notInclude(recorded, secret)
				}
			}),
			{ recorder },
		)
	})

	it.effect("reads a whole organization in one query per metric, attributing each project", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const stub = stubFetch(calls, {
			monitoring: (call) =>
				call.metricType === REQUEST_COUNT
					? json({
							timeSeries: [
								...requestCountSeries("shop-prod").timeSeries,
								...requestCountSeries("shop-staging").timeSeries,
							],
						})
					: undefined,
			assets: () => json({ results: [project("shop-prod", "111"), project("shop-staging", "222")] }),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				// The reader account lives in the host project; its roles are granted on the organization.
				yield* insertConnector(testDb, CONNECTOR_A, { scope: ["organization", "123456789012"] })
				assert.deepInclude(yield* pollAll, { polled: 1, rowsIngested: 4, failures: 0 })
				assert.deepStrictEqual(
					Arr.map(calls.impersonate, (call) => call.account),
					[READER_A],
				)
				assert.lengthOf(calls.monitoring, QUERY_COUNT)
				assert.isTrue(
					Arr.every(calls.monitoring, (call) => call.scope === "organizations/123456789012"),
				)
				assert.deepStrictEqual(
					Arr.map(calls.assets, (call) => call.scope),
					["organizations/123456789012"],
				)

				const payload = JSON.parse(nth(calls.ingest, 0).body)
				const accounts = payload.resourceMetrics.map(
					(resource: {
						resource: { attributes: Array<{ key: string; value: { stringValue: string } }> }
					}) =>
						Option.getOrUndefined(
							Option.map(
								Arr.findFirst(
									resource.resource.attributes,
									(attribute) => attribute.key === "cloud.account.id",
								),
								(attribute) => attribute.value.stringValue,
							),
						),
				)
				assert.sameMembers(accounts, ["shop-prod", "shop-staging"])
				assert.deepStrictEqual(yield* inventory(testDb, CONNECTOR_A), [
					["shop-prod", "cloudresourcemanager.googleapis.com/Project", "shop-prod"],
					["shop-staging", "cloudresourcemanager.googleapis.com/Project", "shop-staging"],
				])
			}),
		)
	})

	it.effect("advances the watermark tick by tick, and waits out a live lease", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		return run(
			testDb,
			stubFetch(calls),
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* pollAll
				// The tick hands its lease back when it ends.
				assert.isNull((yield* pollState(testDb, CONNECTOR_A)).metrics_lease_until)

				// A tick that starts while another still holds the lease does nothing.
				yield* Effect.promise(() =>
					executeSql(testDb, "UPDATE gcp_connectors SET metrics_lease_until = $1", [
						DateTime.formatIso(DateTime.makeUnsafe(now + 3 * minute)),
					]),
				)
				yield* TestClock.setTime(now + minute)
				assert.deepInclude(yield* pollAll, { polled: 0, calls: 0 })
				assert.lengthOf(calls.oauth, 1)

				// The next cron tick reads exactly the five minutes that followed.
				yield* TestClock.setTime(now + 5 * minute)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0 })
				const second = calls.monitoring.at(-1)!.params
				assert.strictEqual(second.get("interval.startTime"), "2026-10-08T12:25:00.000Z")
				assert.strictEqual(second.get("interval.endTime"), "2026-10-08T12:30:00.000Z")
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(state.metrics_watermark_at?.getTime(), horizon + 5 * minute)

				// Metrics that were off for days resume with the last hour, not a replay of the gap.
				yield* Effect.promise(() =>
					executeSql(testDb, "UPDATE gcp_connectors SET metrics_watermark_at = $1", [
						"2026-10-01T00:00:00.000Z",
					]),
				)
				yield* TestClock.setTime(now + 10 * minute)
				yield* pollAll
				assert.strictEqual(
					calls.monitoring.at(-1)!.params.get("interval.startTime"),
					"2026-10-08T11:35:00.000Z",
				)
			}),
		)
	})

	it.effect("polls only connectors with metrics enabled", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		return run(
			testDb,
			stubFetch(calls),
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A, { metricsEnabled: false })
				assert.deepInclude(yield* pollAll, { polled: 0, deferred: 0, calls: 0 })
				assert.isNull((yield* pollState(testDb, CONNECTOR_A)).metrics_lease_until)

				yield* insertConnector(testDb, CONNECTOR_B, { projectId: "acme-staging" })
				assert.deepInclude(yield* pollAll, { polled: 1 })
				assert.deepStrictEqual(
					Arr.map(calls.impersonate, (call) => call.account),
					["maple-028f2b3c4d5e4f708192a3b4@acme-staging.iam.gserviceaccount.com"],
				)
			}),
		)
	})

	it.effect("reads nothing for a paused source and moves its watermark to now", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		return run(
			testDb,
			stubFetch(calls),
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* Effect.promise(() =>
					executeSql(
						testDb,
						"UPDATE sources SET paused_at = now() WHERE id = (SELECT source_id FROM gcp_connectors WHERE id = $1)",
						[CONNECTOR_A],
					),
				)
				assert.deepInclude(yield* pollAll, { polled: 1, rowsIngested: 0 })
				assert.deepStrictEqual(
					[calls.impersonate.length, calls.monitoring.length, calls.ingest.length],
					[0, 0, 0],
				)
				assert.isNotNull((yield* pollState(testDb, CONNECTOR_A)).metrics_watermark_at)
			}),
		)
	})

	it.effect("is a no-op without a service account key", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		return run(
			testDb,
			stubFetch(calls),
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 0, calls: 0 })
				assert.deepStrictEqual(calls, makeCalls())
				assert.isNull((yield* pollState(testDb, CONNECTOR_A)).metrics_lease_until)
			}),
			{ key: null },
		)
	})

	it.effect("tells a scope that has not run the script what to do, for one call per tick", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const recorder = makeRecorder()
		const stub = stubFetch(calls, {
			impersonate: (account) =>
				account === READER_A ? googleError(403, "PERMISSION_DENIED") : undefined,
			monitoring: onlyRequestCount,
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* insertConnector(testDb, CONNECTOR_B, { orgId: "org_other", projectId: "other-prod" })
				const summary = yield* pollAll
				// The denied connector does not hold back the other organization's.
				assert.deepInclude(summary, { polled: 2, failures: 1, rowsIngested: 2 })
				assert.isTrue(Arr.every(calls.monitoring, (call) => call.scope === "projects/other-prod"))

				const denied = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(denied.last_metrics_error, CANNOT_SIGN_IN)
				assert.isNull(denied.metrics_watermark_at)
				assert.isNull(denied.last_metrics_received_at)

				// Retried at tick cadence, and an expected state is not an exception on a span.
				yield* TestClock.setTime(now + 5 * minute)
				yield* pollAll
				assert.lengthOf(
					Arr.filter(calls.impersonate, (call) => call.account === READER_A),
					2,
				)
				assert.notInclude(recorder.text(), "must not be stored")
				// A refused impersonation fails no span, the request's own Client span included.
				assert.deepStrictEqual(recorder.failedSpans(), [])
			}),
			{ recorder },
		)
	})

	it.effect("says a connection that was read before can no longer sign in", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		let impersonate: () => Response | undefined = () => undefined
		const stub = stubFetch(calls, { impersonate: () => impersonate(), monitoring: onlyRequestCount })
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0 })
				impersonate = () => googleError(403, "PERMISSION_DENIED")
				yield* TestClock.setTime(now + 5 * minute)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 1 })
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(
					state.last_metrics_error,
					"Maple can no longer sign in as this connection's read-only service account. The account was deleted, or the grant to Maple was removed or is blocked by an organization policy. Run the setup script again or redo the read-only steps: either restores both. (IAM Credentials returned 403 PERMISSION_DENIED)",
				)
				assert.strictEqual(state.last_metrics_received_at?.getTime(), now)
			}),
		)
	})

	it.effect(
		"reports each tick on the connector's source: a lost sign-in fails it, a read clears it",
		() => {
			const testDb = createTestDb(trackedDbs)
			const calls = makeCalls()
			let impersonate: () => Response | undefined = () => undefined
			const stub = stubFetch(calls, { impersonate: () => impersonate(), monitoring: onlyRequestCount })
			return run(
				testDb,
				stub,
				Effect.gen(function* () {
					yield* insertConnector(testDb, CONNECTOR_A)
					yield* pollAll
					const ok = yield* sourcePollState(testDb, CONNECTOR_A)
					assert.strictEqual(ok.last_poll_ok_at?.getTime(), now)
					assert.isNull(ok.last_poll_error)

					impersonate = () => googleError(403, "PERMISSION_DENIED")
					yield* TestClock.setTime(now + 5 * minute)
					yield* pollAll
					const failed = yield* sourcePollState(testDb, CONNECTOR_A)
					// The source says what the connection says, and a refused sign-in is a disconnect.
					assert.strictEqual(
						failed.last_poll_error,
						(yield* pollState(testDb, CONNECTOR_A)).last_metrics_error,
					)
					assert.include(failed.last_poll_error, "can no longer sign in")
					assert.strictEqual(failed.last_poll_at?.getTime(), now + 5 * minute)
					assert.strictEqual(failed.last_poll_ok_at?.getTime(), now)
					assert.strictEqual(failed.disconnected_at?.getTime(), now + 5 * minute)

					impersonate = () => undefined
					yield* TestClock.setTime(now + 10 * minute)
					yield* pollAll
					const recovered = yield* sourcePollState(testDb, CONNECTOR_A)
					assert.strictEqual(recovered.last_poll_ok_at?.getTime(), now + 10 * minute)
					assert.isNull(recovered.last_poll_error)
					assert.isNull(recovered.disconnected_at)
				}),
			)
		},
	)

	it.effect("names an organization's host project, and its parts when it is too large", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		// The first query is answered, the second is rate limited.
		let monitoring = (_call: MonitoringCall): Response | undefined =>
			calls.monitoring.length === 1
				? json(requestCountSeries())
				: googleError(429, "RESOURCE_EXHAUSTED")
		const stub = stubFetch(calls, { monitoring: (call) => monitoring(call) })
		const metricsError = pollState(testDb, CONNECTOR_A).pipe(
			Effect.map((state) => state.last_metrics_error),
		)
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A, { scope: ["organization", "123456789012"] })
				yield* pollAll
				assert.strictEqual(
					yield* metricsError,
					"Google rate-limited the Cloud Monitoring API for the host project acme-prod. Maple retries in 5 minutes. If this repeats, raise that API's quota on the project. (Cloud Monitoring returned 429 RESOURCE_EXHAUSTED)",
				)

				monitoring = (call) =>
					call.metricType === REQUEST_COUNT
						? json({ ...requestCountSeries(), nextPageToken: `page-${calls.monitoring.length}` })
						: undefined
				yield* TestClock.setTime(now + 5 * minute)
				yield* pollAll
				assert.strictEqual(
					yield* metricsError,
					`1 of ${METRIC_COUNT} metric queries were not read in full: the organization holds more series than one read takes. To collect all of it, connect its folders or projects separately.`,
				)
			}),
		)
	})

	it.effect("stops paging a metric at the cap and reports it", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const stub = stubFetch(calls, {
			monitoring: (call) =>
				call.metricType === REQUEST_COUNT
					? json({ ...requestCountSeries(), nextPageToken: `page-${calls.monitoring.length}` })
					: undefined,
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				const summary = yield* pollAll
				assert.deepInclude(summary, { polled: 1, failures: 0, incompleteMetrics: 1 })
				const pages = Arr.filter(calls.monitoring, (call) => call.metricType === REQUEST_COUNT)
				assert.lengthOf(pages, MAX_PAGES_PER_METRIC)
				assert.isNull(nth(pages, 0).params.get("pageToken"))
				assert.isNotNull(pages.at(-1)!.params.get("pageToken"))
				// What was read is kept, and the window is not read again.
				assert.strictEqual(summary.rowsIngested, 2 * MAX_PAGES_PER_METRIC)
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(state.metrics_watermark_at?.getTime(), horizon)
				assert.strictEqual(
					state.last_metrics_error,
					`1 of ${METRIC_COUNT} metric queries were not read in full: the project holds more series than one read takes. To collect all of it, write to support@maple.dev.`,
				)
			}),
		)
	})

	it.effect("stops every poll in flight once the tick has made its share of requests", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		// Every query has another page, so a connector alone would make 460 requests.
		const stub = stubFetch(calls, { monitoring: () => json({ nextPageToken: "more" }) })
		const connectorId = (index: number) => `0${index.toString(16)}8f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8`
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				// Two organizations, so the per-organization cap is not what stops them.
				for (let index = 0; index < 12; index++) {
					yield* insertConnector(testDb, connectorId(index), {
						orgId: index < 6 ? "org_gcp" : "org_other",
						projectId: `acme-prod-${index}`,
					})
				}
				const summary = yield* pollAll
				// Three polls run at once, so the gate can be passed by a request or two each.
				assert.isAtLeast(summary.calls, 3_000)
				assert.isBelow(summary.calls, 3_010)
				// The polls in flight stopped mid-table, and the connectors behind them never started.
				assert.isAbove(summary.incompleteMetrics, 0)
				assert.isAbove(summary.deferred, 0)
			}),
		)
	})

	it.effect("reads a metric type the scope never used as empty, not as a failure", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		let everyTypeUnknown = false
		const stub = stubFetch(calls, {
			monitoring: (call) =>
				everyTypeUnknown || call.metricType !== REQUEST_COUNT
					? googleError(404, "NOT_FOUND")
					: json(requestCountSeries()),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0, rowsIngested: 2 })
				assert.lengthOf(calls.monitoring, QUERY_COUNT)
				assert.isNull((yield* pollState(testDb, CONNECTOR_A)).last_metrics_error)

				// A scope with nothing in it is an empty poll that still moves on.
				everyTypeUnknown = true
				yield* TestClock.setTime(now + 5 * minute)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0, rowsIngested: 0 })
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.isNull(state.last_metrics_error)
				assert.strictEqual(state.metrics_watermark_at?.getTime(), horizon + 5 * minute)
			}),
		)
	})

	it.effect("keeps each instance's 25 statements that ran longest, and only those", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		// orders-db ran 26 statements, q1 the shortest; billing-db one.
		const statements = [
			...Array.from(
				{ length: 26 },
				(_, index) => ["orders-db", `q${index + 1}`, (index + 1) * 1_000] as const,
			),
			["billing-db", "b1", 500] as const,
		]
		const stub = stubFetch(calls, {
			monitoring: (call) =>
				Str.startsWith(PER_QUERY)(call.metricType)
					? json(statementSeries(call.metricType, statements))
					: undefined,
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0 })
				// Something ranked, so every metric was read.
				assert.lengthOf(calls.monitoring, METRIC_COUNT)
				const ranking = Option.getOrThrow(
					Arr.findFirst(
						calls.monitoring,
						(call) => call.metricType === `${PER_QUERY}/execution_time`,
					),
				)
				// One point over the whole window, per instance and statement.
				assert.strictEqual(ranking.params.get("aggregation.alignmentPeriod"), "3600s")
				assert.includeMembers(ranking.params.getAll("aggregation.groupByFields"), [
					"resource.label.resource_id",
					"metric.label.query_hash",
					"metric.label.querystring",
				])

				const points = shippedPoints(calls)
				const kept = (metric: string) =>
					Arr.map(
						Arr.filter(points, (point) => point.metric === metric),
						(point) => point.attributes["gcp.metric.labels.query_hash"],
					)
				const top = [...Array.from({ length: 25 }, (_, index) => `q${index + 2}`), "b1"]
				assert.sameMembers(kept("gcp.cloud_sql.query.statement.execution.time"), top)
				assert.sameMembers(kept("gcp.cloud_sql.query.statement.calls"), top)
				assert.sameMembers(kept("gcp.cloud_sql.query.statement.rows"), top)
				// p50, p95 and p99 of each.
				assert.lengthOf(kept("gcp.cloud_sql.query.statement.duration"), 3 * top.length)

				const execution = Option.getOrThrow(
					Arr.findFirst(
						points,
						(point) =>
							point.metric === "gcp.cloud_sql.query.statement.execution.time" &&
							point.attributes["gcp.metric.labels.query_hash"] === "q26",
					),
				)
				// Microseconds, stored as seconds; the text under the semantic convention's name.
				assert.deepInclude(execution, { value: 0.026 })
				assert.strictEqual(execution.attributes["db.query.text"], "select q26")
			}),
		)
	})

	it.effect("reads nothing more of Query Insights when no statement ran", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		return run(
			testDb,
			stubFetch(calls, { monitoring: onlyRequestCount }),
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* pollAll
				assert.deepStrictEqual(
					Arr.map(
						Arr.filter(calls.monitoring, (call) => Str.startsWith(PER_QUERY)(call.metricType)),
						(call) => call.metricType,
					),
					[`${PER_QUERY}/execution_time`],
				)
				assert.isNull((yield* pollState(testDb, CONNECTOR_A)).last_metrics_error)
			}),
		)
	})

	it.effect("skips a metric Cloud Monitoring rejects and still ships the rest", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const rejected = "run.googleapis.com/request_latencies"
		const stub = stubFetch(calls, {
			monitoring: (call) =>
				call.metricType === rejected ? googleError(400, "INVALID_ARGUMENT") : onlyRequestCount(call),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0, rowsIngested: 2 })
				assert.lengthOf(calls.monitoring, QUERY_COUNT)
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(
					state.last_metrics_error,
					queriesFailed(1, rejected, "400 INVALID_ARGUMENT"),
				)
				assert.strictEqual(state.metrics_watermark_at?.getTime(), horizon)
			}),
		)
	})

	it.effect("stops at the first denied query and keeps the window for the next tick", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const stub = stubFetch(calls, { monitoring: () => googleError(403, "PERMISSION_DENIED") })
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 1, rowsIngested: 0 })
				assert.lengthOf(calls.monitoring, 1)
				assert.lengthOf(calls.ingest, 0)
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(state.last_metrics_error, READ_DENIED)
				assert.isNull(state.metrics_watermark_at)
			}),
		)
	})

	it.effect("names missing billing or a disabled API, and stores nothing of what Google wrote", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const recorder = makeRecorder()
		let monitoring = () => json(NO_BILLING_ANSWER, 403)
		let impersonate: () => Response | undefined = () => undefined
		const stub = stubFetch(calls, {
			impersonate: () => impersonate(),
			monitoring: () => monitoring(),
			assets: () =>
				googleError(403, "PERMISSION_DENIED", [
					{ "@type": "type.googleapis.com/google.rpc.Help", links: [] },
					errorInfo("SERVICE_DISABLED"),
				]),
		})
		const metricsError = pollState(testDb, CONNECTOR_A).pipe(
			Effect.map((state) => state.last_metrics_error),
		)
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* pollAll
				// Google's no-billing answer has no code for its cause: its sentence is recognised.
				assert.strictEqual(yield* metricsError, NO_BILLING)
				assert.strictEqual(
					(yield* pollState(testDb, CONNECTOR_A)).last_resources_error,
					"The Cloud Asset Inventory API is switched off in the project acme-prod. Switch it on in the console, or run the setup script again. (Cloud Asset Inventory returned 403 PERMISSION_DENIED, SERVICE_DISABLED)",
				)

				monitoring = () => googleError(403, "PERMISSION_DENIED", [errorInfo("BILLING_DISABLED")])
				yield* TestClock.setTime(now + 5 * minute)
				yield* pollAll
				assert.strictEqual(yield* metricsError, NO_BILLING)

				// A reason that does not read like one of Google's codes is dropped.
				monitoring = () =>
					googleError(403, "PERMISSION_DENIED", [errorInfo("billing: see example.com")])
				yield* TestClock.setTime(now + 10 * minute)
				yield* pollAll
				assert.strictEqual(yield* metricsError, READ_DENIED)

				// Signing in as the reader does not go through the host project.
				impersonate = () => googleError(403, "PERMISSION_DENIED", [errorInfo("SERVICE_DISABLED")])
				yield* TestClock.setTime(now + 15 * minute)
				yield* pollAll
				assert.strictEqual(
					yield* metricsError,
					Str.replace("DENIED)", "DENIED, SERVICE_DISABLED)")(CANNOT_SIGN_IN),
				)

				// Details of another form cost neither the status code nor the poll.
				impersonate = () => undefined
				monitoring = () =>
					json({ error: { status: "PERMISSION_DENIED", details: "BILLING_DISABLED" } }, 403)
				yield* TestClock.setTime(now + 20 * minute)
				yield* pollAll
				assert.strictEqual(yield* metricsError, READ_DENIED)

				const recorded = recorder.text()
				assert.include(recorded, "has no active billing account")
				for (const text of [
					"Please enable billing",
					"must not be stored",
					"example.com",
					"123456789012",
				]) {
					assert.notInclude(recorded, text)
				}
			}),
			{ recorder },
		)
	})

	it.effect("reads a page again when Google's answer is cut short, instead of skipping its data", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		let requestCountCalls = 0
		const stub = stubFetch(calls, {
			monitoring: (call) =>
				call.metricType === REQUEST_COUNT && requestCountCalls++ === 0
					? new Response('{"timeSeries": [', { headers: { "content-type": "application/json" } })
					: onlyRequestCount(call),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0, rowsIngested: 2 })
				assert.lengthOf(calls.monitoring, QUERY_COUNT + 1)
				assert.isNull((yield* pollState(testDb, CONNECTOR_A)).last_metrics_error)
			}),
		)
	})

	it.effect("tries a query Google failed once more, then skips it for this window", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const flaky = "run.googleapis.com/request_latencies"
		const broken = "run.googleapis.com/container/instance_count"
		let flakyCalls = 0
		const stub = stubFetch(calls, {
			monitoring: (call) => {
				if (call.metricType === broken) return googleError(503, "UNAVAILABLE")
				if (call.metricType === flaky && flakyCalls++ === 0) return googleError(500, "INTERNAL")
				return onlyRequestCount(call)
			},
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0, rowsIngested: 2 })
				assert.lengthOf(calls.monitoring, QUERY_COUNT + 2)
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(state.last_metrics_error, queriesFailed(1, broken, "503 UNAVAILABLE"))
				assert.strictEqual(state.metrics_watermark_at?.getTime(), horizon)
			}),
		)
	})

	it.effect("stops querying when the quota runs out, keeping and moving past what it read", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const stub = stubFetch(calls, {
			// The first query is answered, the second is rate limited.
			monitoring: () =>
				calls.monitoring.length === 1
					? json(requestCountSeries())
					: googleError(429, "RESOURCE_EXHAUSTED"),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0 })
				assert.lengthOf(calls.monitoring, 2)
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(
					state.last_metrics_error,
					"Google rate-limited the Cloud Monitoring API for the project acme-prod. Maple retries in 5 minutes. If this repeats, raise that API's quota on the project. (Cloud Monitoring returned 429 RESOURCE_EXHAUSTED)",
				)
				assert.strictEqual(state.metrics_watermark_at?.getTime(), horizon)
			}),
		)
	})

	it.effect("holds a connector whose every read was rate limited, keeping its source's last report", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		let limited = false
		const stub = stubFetch(calls, {
			monitoring: (call) => (limited ? googleError(429, "RESOURCE_EXHAUSTED") : onlyRequestCount(call)),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* pollAll
				limited = true
				yield* TestClock.setTime(now + 5 * minute)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 1 })
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(
					state.last_metrics_error,
					"Google rate-limited the Cloud Monitoring API for the project acme-prod. Maple retries in 15 minutes. If this repeats, raise that API's quota on the project. (Cloud Monitoring returned 429 RESOURCE_EXHAUSTED)",
				)
				assert.strictEqual(state.metrics_hold_until?.getTime(), now + 20 * minute)
				// A rate limit is not the source's failure: it keeps the last report until it goes stale.
				const source = yield* sourcePollState(testDb, CONNECTOR_A)
				assert.deepStrictEqual([source.last_poll_at?.getTime(), source.last_poll_error], [now, null])
				yield* TestClock.setTime(now + 10 * minute)
				assert.deepInclude(yield* pollAll, { polled: 0, calls: 0 })
			}),
		)
	})

	it.effect("a rate-limit hold never shortens a longer organization hold set while it polled", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const orgHoldUntil = now + 5 * minute + 30 * minute
		let limited = false
		const stub = stubFetch(calls, {
			monitoring: async (call) => {
				if (!limited) return onlyRequestCount(call)
				// A sibling's ingest refusal holds the whole organization while this poll runs.
				await executeSql(testDb, "UPDATE gcp_connectors SET metrics_hold_until = $1", [
					DateTime.formatIso(DateTime.makeUnsafe(orgHoldUntil)),
				])
				return googleError(429, "RESOURCE_EXHAUSTED")
			},
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* pollAll
				limited = true
				yield* TestClock.setTime(now + 5 * minute)
				yield* pollAll
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(state.metrics_hold_until?.getTime(), orgHoldUntil)
			}),
		)
	})

	it.effect("stops a poll at its time budget when Google does not answer, keeping the window", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		let reached = () => {}
		const firstQuery = new Promise<void>((resolve) => {
			reached = resolve
		})
		const stub = stubFetch(calls, {
			monitoring: () => {
				reached()
				return new Promise<Response>(() => {})
			},
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				const fiber = yield* Effect.forkChild(pollAll)
				yield* Effect.promise(() => firstQuery)
				yield* TestClock.adjust("2 minutes")
				assert.deepInclude(yield* Fiber.join(fiber), { polled: 1, failures: 1 })
				// A few queries time out and pass the poll's minute; the rest are never sent.
				assert.isBelow(calls.monitoring.length, QUERY_COUNT)
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(
					state.last_metrics_error,
					"Maple's request to Google's Cloud Monitoring API failed. Maple retries in 5 minutes. If this repeats, write to support@maple.dev. (Cloud Monitoring request timed out)",
				)
				assert.isNull(state.metrics_watermark_at)
			}),
		)
	})

	it.effect("holds every connector of an organization that is over its plan limit for 30 minutes", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const paused =
			"Metrics are paused: this Maple organization is over its plan limit. Maple tries again in 30 minutes. See Settings, Billing."
		return run(
			testDb,
			stubFetch(calls, { monitoring: onlyRequestCount, ingestStatus: 402 }),
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				// A second connector of the organization that another tick still holds for a minute.
				yield* insertConnector(testDb, CONNECTOR_B, { projectId: "acme-staging" })
				yield* Effect.promise(() =>
					executeSql(testDb, "UPDATE gcp_connectors SET metrics_lease_until = $1 WHERE id = $2", [
						DateTime.formatIso(DateTime.makeUnsafe(now + minute)),
						CONNECTOR_B,
					]),
				)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 1, rowsIngested: 0 })
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(state.last_metrics_error, paused)
				assert.isNull(state.metrics_watermark_at)

				// Neither is read again before the hold is over, and the sibling's lease is left alone.
				assert.strictEqual(state.metrics_hold_until?.getTime(), now + 30 * minute)
				const sibling = yield* pollState(testDb, CONNECTOR_B)
				assert.strictEqual(sibling.last_metrics_error, paused)
				assert.strictEqual(sibling.metrics_hold_until?.getTime(), now + 30 * minute)
				assert.strictEqual(sibling.metrics_lease_until?.getTime(), now + minute)
				yield* TestClock.setTime(now + 25 * minute)
				assert.deepInclude(yield* pollAll, { polled: 0, calls: 0 })
			}),
		)
	})

	it.effect(
		"holds an org whose key the gateway refused, then reads the held minutes instead of skipping them",
		() => {
			const testDb = createTestDb(trackedDbs)
			const calls = makeCalls()
			let ingestStatus = 200
			return run(
				testDb,
				stubFetch(calls, {
					// A point in the last minute of whatever window is read, so every poll ships.
					monitoring: (call) => {
						if (call.metricType !== REQUEST_COUNT) return undefined
						const endMs = Date.parse(call.params.get("interval.endTime") ?? "")
						const series = requestCountSeries().timeSeries[0]
						const point = {
							interval: {
								startTime: DateTime.formatIso(DateTime.makeUnsafe(endMs - minute)),
								endTime: DateTime.formatIso(DateTime.makeUnsafe(endMs)),
							},
							value: { int64Value: "7" },
						}
						return json({ timeSeries: [{ ...series, points: [point] }] })
					},
					ingestStatus: () => ingestStatus,
				}),
				Effect.gen(function* () {
					yield* insertConnector(testDb, CONNECTOR_A)
					yield* pollAll
					assert.strictEqual(
						(yield* pollState(testDb, CONNECTOR_A)).metrics_watermark_at?.getTime(),
						horizon,
					)

					// A revoked key is a refusal like a billing stop: the org is held, not read every tick.
					ingestStatus = 403
					yield* TestClock.setTime(now + 5 * minute)
					assert.deepInclude(yield* pollAll, { polled: 1, failures: 1 })
					const held = yield* pollState(testDb, CONNECTOR_A)
					assert.include(held.last_metrics_error, "refused this organization's key")
					assert.strictEqual(held.metrics_hold_until?.getTime(), now + 35 * minute)
					assert.strictEqual(held.metrics_watermark_at?.getTime(), horizon)
					yield* TestClock.setTime(now + 10 * minute)
					assert.deepInclude(yield* pollAll, { polled: 0, calls: 0 })

					// Once the hold runs out, the poll starts where the last good one ended.
					ingestStatus = 200
					yield* TestClock.setTime(now + 35 * minute)
					assert.deepInclude(yield* pollAll, { polled: 1, failures: 0 })
					assert.strictEqual(
						calls.monitoring.at(-1)!.params.get("interval.startTime"),
						DateTime.formatIso(DateTime.makeUnsafe(horizon)),
					)
					const resumed = yield* pollState(testDb, CONNECTOR_A)
					assert.strictEqual(resumed.metrics_watermark_at?.getTime(), horizon + 35 * minute)
					assert.isNull(resumed.last_metrics_error)
				}),
			)
		},
	)

	it.effect("takes at most ten connectors of one organization per tick, the rest next time", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const connectorId = (index: number) => `0${index.toString(16)}8f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8`
		const other = "ff8f2b3c-4d5e-4f70-8192-a3b4c5d6e7f8"
		return run(
			testDb,
			stubFetch(calls),
			Effect.gen(function* () {
				for (let index = 0; index < 12; index++) {
					yield* insertConnector(testDb, connectorId(index), { projectId: `acme-prod-${index}` })
				}
				yield* insertConnector(testDb, other, { orgId: "org_other", projectId: "other-prod" })
				assert.deepInclude(yield* pollAll, { polled: 11, deferred: 2 })
				assert.isNotNull((yield* pollState(testDb, other)).metrics_watermark_at)

				// Never polled sorts first: the two that waited are taken before the ones that are due
				// again. Connectors run concurrently, so the call order is not the candidate order.
				yield* TestClock.setTime(now + 5 * minute)
				const before = calls.impersonate.length
				assert.deepInclude(yield* pollAll, { polled: 11, deferred: 2 })
				const taken = Arr.map(
					calls.impersonate.slice(before),
					(call) => Str.split("@")(call.account)[1],
				)
				assert.includeMembers(taken, [
					"acme-prod-10.iam.gserviceaccount.com",
					"acme-prod-11.iam.gserviceaccount.com",
				])
			}),
		)
	})

	it.effect("fails the tick, without the key in the error, when Google rejects Maple's sign-in", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const stub = stubFetch(calls, {
			oauth: () => json({ error: "invalid_grant", error_description: "Invalid JWT Signature." }, 400),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				const error = yield* Effect.flip(pollAll)
				assert.deepInclude(error, {
					_tag: "@maple/api/integrations/GcpApiError",
					kind: "invalid",
					message: "Google OAuth returned 400 invalid_grant",
				})
				assert.lengthOf(calls.impersonate, 0)
				// Maple's own misconfiguration is not the customer's error.
				assert.isNull((yield* pollState(testDb, CONNECTOR_A)).last_metrics_error)
			}),
		)
	})

	it.effect("fails the tick on a key that is not a service account key, without quoting it", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const notAKey = Buffer.from(JSON.stringify({ private_key: "super-secret-material" })).toString(
			"base64",
		)
		return run(
			testDb,
			stubFetch(calls),
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				const error = yield* Effect.flip(pollAll)
				assert.strictEqual(
					error.message,
					"MAPLE_GCP_SERVICE_ACCOUNT_KEY is not a base64-encoded service account key",
				)
				assert.notInclude(JSON.stringify(error), "super-secret-material")
				assert.lengthOf(calls.oauth, 0)
			}),
			{ key: notAKey },
		)
	})
})

describe("GcpMetricsService resource inventory", () => {
	it.effect("syncs the scope's resources hourly, replacing what changed and removing what is gone", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		let results: ReadonlyArray<unknown> = [
			project("acme-prod", "111"),
			runService("checkout"),
			// The same name twice in one page is stored once.
			{ ...runService("cart"), displayName: "cart (listed twice)" },
			runService("cart"),
			// Nothing to attribute it to: not stored.
			{ name: "//cloudresourcemanager.googleapis.com/folders/42", assetType: "x/Folder" },
		]
		const stub = stubFetch(calls, {
			assets: (call) =>
				call.params.get("pageToken") === null
					? json({ results: results.slice(0, 2), nextPageToken: "next" })
					: json({ results: results.slice(2) }),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A, { scope: ["folder", "42"] })
				yield* pollAll
				assert.lengthOf(calls.assets, 2)
				assert.deepInclude(calls.assets[0], {
					scope: "folders/42",
					authorization: `Bearer ${READER_TOKEN}`,
					quotaProject: "acme-prod",
				})
				assert.deepStrictEqual(nth(calls.assets, 0).params.getAll("assetTypes"), [...GCP_ASSET_TYPES])
				assert.deepStrictEqual(yield* inventory(testDb, CONNECTOR_A), [
					["acme-prod", "cloudresourcemanager.googleapis.com/Project", "acme-prod"],
					["acme-prod", "run.googleapis.com/Service", "cart"],
					["acme-prod", "run.googleapis.com/Service", "checkout"],
				])
				const synced = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(synced.resources_synced_at?.getTime(), now)
				assert.isNull(synced.last_resources_error)

				// Metrics ticks in between leave the inventory alone.
				results = [
					project("acme-prod", "111"),
					{ ...runService("checkout"), displayName: "Checkout" },
				]
				yield* TestClock.setTime(now + 55 * minute)
				yield* pollAll
				assert.lengthOf(calls.assets, 2)

				yield* TestClock.setTime(now + 60 * minute)
				yield* pollAll
				assert.lengthOf(calls.assets, 4)
				assert.deepStrictEqual(yield* inventory(testDb, CONNECTOR_A), [
					["acme-prod", "cloudresourcemanager.googleapis.com/Project", "acme-prod"],
					["acme-prod", "run.googleapis.com/Service", "Checkout"],
				])
			}),
		)
	})

	it.effect("stores each Cloud SQL instance's settings on its inventory row", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const instanceName = (name: string) =>
			`//cloudsql.googleapis.com/projects/acme-prod/instances/${name}`
		const asset = (name: string, data: Record<string, unknown>) => ({
			name: instanceName(name),
			resource: { data: { name, project: "acme-prod", databaseVersion: "POSTGRES_15", ...data } },
		})
		const stub = stubFetch(calls, {
			assets: () =>
				json({
					results: Arr.map(["orders-db", "orders-replica"], (name) => ({
						name: instanceName(name),
						assetType: "sqladmin.googleapis.com/Instance",
						displayName: name,
					})),
				}),
			// The replica on a page of its own: it takes its primary's limit across pages.
			instances: (call) =>
				call.params.get("pageToken") === null
					? json({
							assets: [
								asset("orders-db", {
									settings: {
										tier: "db-custom-4-16384",
										insightsConfig: { queryInsightsEnabled: true },
									},
								}),
							],
							nextPageToken: "next",
						})
					: json({
							assets: [
								asset("orders-replica", {
									masterInstanceName: "acme-prod:orders-db",
									settings: { tier: "db-custom-1-3840" },
								}),
							],
						}),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* pollAll
				assert.lengthOf(calls.instances, 2)
				assert.deepInclude(calls.instances[0], {
					scope: "projects/acme-prod",
					authorization: `Bearer ${READER_TOKEN}`,
					quotaProject: "acme-prod",
				})
				assert.strictEqual(nth(calls.instances, 0).params.get("contentType"), "RESOURCE")
				assert.strictEqual(
					nth(calls.instances, 0).params.get("assetTypes"),
					"sqladmin.googleapis.com/Instance",
				)
				const stored = yield* Effect.promise(() =>
					queryFirstRow<{ readonly settings: ReadonlyArray<ReadonlyArray<unknown>> }>(
						testDb,
						`SELECT json_agg(json_build_array(display_name, details->'maxConnections', details->'primary')
						        ORDER BY name) AS settings
						 FROM gcp_resources WHERE connector_id = $1`,
						[CONNECTOR_A],
					),
				)
				assert.deepStrictEqual(stored?.settings, [
					["orders-db", 500, null],
					["orders-replica", 500, "acme-prod:orders-db"],
				])
				assert.isNull((yield* pollState(testDb, CONNECTOR_A)).last_resources_error)
			}),
		)
	})

	it.effect("reports a denied inventory on its own field, retries it, and still ships metrics", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		const stub = stubFetch(calls, {
			monitoring: onlyRequestCount,
			assets: () => googleError(403, "PERMISSION_DENIED"),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				assert.deepInclude(yield* pollAll, { polled: 1, failures: 0, rowsIngested: 2 })
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(
					state.last_resources_error,
					"Google denied the resource listing for project acme-prod. Cloud Asset Viewer is missing. Grant it with the setup script, the console steps or your Terraform. (Cloud Asset Inventory returned 403 PERMISSION_DENIED)",
				)
				assert.isNull(state.resources_synced_at)
				assert.isNull(state.last_metrics_error)
				assert.strictEqual(state.metrics_watermark_at?.getTime(), horizon)

				yield* TestClock.setTime(now + 5 * minute)
				yield* pollAll
				assert.lengthOf(calls.assets, 2)
			}),
		)
	})

	it.effect("keeps the stored inventory when a resource search answers an empty 200", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		let empty: string | undefined
		const stub = stubFetch(calls, {
			assets: () =>
				empty === undefined
					? json({ results: [runService("checkout")] })
					: new Response(empty, { status: 200 }),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* pollAll
				// The SDK reads both as `{}`, which would end the listing with nothing in it.
				yield* Effect.forEach(["", "null"], (body, index) =>
					Effect.gen(function* () {
						empty = body
						yield* TestClock.setTime(now + (index + 1) * 60 * minute)
						yield* pollAll
						const state = yield* pollState(testDb, CONNECTOR_A)
						assert.isNotNull(state.last_resources_error)
						const names = Arr.map(yield* inventory(testDb, CONNECTOR_A), (row) => row[2])
						assert.deepStrictEqual(names, ["checkout"])
					}),
				)
			}),
		)
	})

	it.effect("keeps what it has when the scope holds more than one sync reads", () => {
		const testDb = createTestDb(trackedDbs)
		const calls = makeCalls()
		let endless = false
		const stub = stubFetch(calls, {
			assets: () =>
				endless
					? json({ results: [runService(`svc-${calls.assets.length}`)], nextPageToken: "more" })
					: json({ results: [runService("checkout")] }),
		})
		return run(
			testDb,
			stub,
			Effect.gen(function* () {
				yield* insertConnector(testDb, CONNECTOR_A)
				yield* pollAll
				endless = true
				yield* TestClock.setTime(now + 60 * minute)
				yield* pollAll
				assert.lengthOf(calls.assets, 1 + MAX_RESOURCE_PAGES)
				const state = yield* pollState(testDb, CONNECTOR_A)
				assert.strictEqual(
					state.last_resources_error,
					"The project holds more than 10,000 resources, so the resource list is incomplete. Metrics are unaffected. For a full list, write to support@maple.dev.",
				)
				// Counted as synced, so the next attempt is in an hour, and nothing was removed.
				assert.strictEqual(state.resources_synced_at?.getTime(), now + 60 * minute)
				const names = Arr.map(yield* inventory(testDb, CONNECTOR_A), (row) => row[2])
				assert.lengthOf(names, 1 + MAX_RESOURCE_PAGES)
				assert.include(names, "checkout")
			}),
		)
	})
})
