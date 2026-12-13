/**
 * Mock Cloudflare OAuth + API server for local end-to-end testing of Maple's Cloudflare
 * integration. Serves the three OAuth endpoints (authorize/token/revoke) plus the
 * /accounts API the way dash.cloudflare.com + api.cloudflare.com/client/v4 do.
 *
 * Point the Maple api at it via .env.local:
 *   CLOUDFLARE_OAUTH_CLIENT_ID=mock-cf-client
 *   CLOUDFLARE_OAUTH_AUTHORIZE_URL=http://127.0.0.1:9781/oauth2/auth
 *   CLOUDFLARE_OAUTH_TOKEN_URL=http://127.0.0.1:9781/oauth2/token
 *   CLOUDFLARE_OAUTH_REVOKE_URL=http://127.0.0.1:9781/oauth2/revoke
 *   MAPLE_CLOUDFLARE_API_BASE_URL=http://127.0.0.1:9781
 */
import { ceil } from "@maple/math"
import { createHash } from "node:crypto"
import { Context, Random, Number as Num, DateTime, Schema, Array as Arr, String as Str } from "effect"

const liveRandom = Context.get(Context.empty(), Random.Random)

const decodeGraphqlBody = Schema.decodeUnknownSync(
	Schema.Struct({
		query: Schema.optionalKey(Schema.String),
		// GraphQL over HTTP reads a null `variables` as absent.
		variables: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.Unknown))),
	}),
)

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const issuedCodes = new Map<string, { challenge: string | null }>()
let revoked = 0

const json = (body: unknown, status = 200) =>
	new Response(encodeJson(body), { status, headers: { "content-type": "application/json" } })

Bun.serve({
	port: 9781,
	async fetch(req) {
		const url = new URL(req.url)
		console.log(`[mock-cf] ${req.method} ${url.pathname}${url.search}`)

		if (url.pathname === "/oauth2/auth") {
			const redirectUri = url.searchParams.get("redirect_uri")
			const state = url.searchParams.get("state")
			const challenge = url.searchParams.get("code_challenge")
			const method = url.searchParams.get("code_challenge_method")
			if (!redirectUri || !state) return new Response("missing redirect_uri/state", { status: 400 })
			if (!challenge || method !== "S256") {
				return new Response("PKCE S256 code_challenge required", { status: 400 })
			}
			const code = `mock-code-${Str.slice(2, 10)(liveRandom.nextDoubleUnsafe().toString(36))}`
			issuedCodes.set(code, { challenge })
			const target = new URL(redirectUri)
			target.searchParams.set("code", code)
			target.searchParams.set("state", state)
			return Response.redirect(target.toString(), 302)
		}

		if (url.pathname === "/oauth2/token" && req.method === "POST") {
			const form = new URLSearchParams(await req.text())
			const grant = form.get("grant_type")
			if (grant === "authorization_code") {
				const code = form.get("code") ?? ""
				const verifier = form.get("code_verifier") ?? ""
				const issued = issuedCodes.get(code)
				if (!issued) return json({ error: "invalid_grant" }, 400)
				const derived = createHash("sha256").update(verifier).digest("base64url")
				if (issued.challenge !== derived) {
					console.log("[mock-cf] PKCE MISMATCH", { expected: issued.challenge, derived })
					return json(
						{ error: "invalid_grant", error_description: "PKCE verification failed" },
						400,
					)
				}
				issuedCodes.delete(code)
				return json({
					access_token: "mock-cf-access-token",
					refresh_token: "mock-cf-refresh-token",
					token_type: "bearer",
					expires_in: 3600,
					scope: form.get("scope") ?? "account.settings:read workers_observability:write",
				})
			}
			if (grant === "refresh_token") {
				return json({
					access_token: "mock-cf-access-token-refreshed",
					refresh_token: "mock-cf-refresh-token",
					token_type: "bearer",
					expires_in: 3600,
				})
			}
			return json({ error: "unsupported_grant_type" }, 400)
		}

		if (url.pathname === "/oauth2/revoke" && req.method === "POST") {
			revoked = Num.increment(revoked)
			console.log(`[mock-cf] token revoked (total ${revoked})`)
			return new Response(null, { status: 200 })
		}

		if (url.pathname === "/accounts") {
			return json({
				success: true,
				errors: [],
				messages: [],
				result: [{ id: "mock-account-1", name: "Maple Mock Account", type: "standard" }],
				result_info: { count: 1, page: 1, per_page: 50, total_count: 1 },
			})
		}

		if (url.pathname === "/zones") {
			const page = Number(url.searchParams.get("page") ?? "1")
			const zones = page === 1 ? MOCK_ZONES : []
			return json({
				success: true,
				errors: [],
				messages: [],
				result: zones,
				result_info: { count: zones.length, page, per_page: 50, total_count: MOCK_ZONES.length },
			})
		}

		if (url.pathname === "/graphql" && req.method === "POST") {
			const body = decodeGraphqlBody(await req.json())
			const query = body.query ?? ""
			if (Str.includes("MapleCfDatasetSettings")(query)) return json({ data: settingsData() })
			if (Str.includes("MapleCfHttpAnalytics")(query)) {
				return json({ data: httpAnalyticsData(body.variables ?? undefined) })
			}
			if (Str.includes("MapleCfWorkersAnalytics")(query)) {
				return json({ data: workersAnalyticsData(body.variables ?? undefined) })
			}
			return json({
				data: null,
				errors: [{ message: `unknown operation: ${Str.slice(0, 60)(query)}` }],
			})
		}

		return json({ success: false, errors: [{ code: 7003, message: "not found" }], result: null }, 404)
	},
})

// Analytics fixtures: deterministic-ish synthetic edge traffic so the poller
// produces plausible cloudflare.* metrics locally.

const zoneFixture = (id: string, name: string) => ({
	id,
	name,
	status: "active",
	account: { id: "mock-account-1", name: "Maple Mock Account" },
	activated_on: "2025-01-01T00:00:00Z",
	created_on: "2025-01-01T00:00:00Z",
	development_mode: 0,
	meta: {},
	modified_on: "2025-01-01T00:00:00Z",
	name_servers: ["ns1.mock.example"],
	original_dnshost: null,
	original_name_servers: null,
	original_registrar: null,
	owner: { id: null, name: null, type: null },
	plan: { id: "pro", name: "Pro" },
	paused: false,
	type: "full",
})

const MOCK_ZONES = [
	zoneFixture("mock-zone-1", "example.com"),
	zoneFixture("mock-zone-2", "assets.example.com"),
]

const datasetSettings = () => ({
	enabled: true,
	notOlderThan: 2419200, // 28 days
	maxDuration: 2678400,
	availableFields: ["count", "edgeTimeToFirstByteMsP50", "cpuTimeP50"],
})

const settingsData = () => ({
	viewer: {
		zones: Arr.map(MOCK_ZONES, (zone) => ({
			zoneTag: zone.id,
			settings: { httpRequestsAdaptiveGroups: datasetSettings() },
		})),
		accounts: [{ settings: { workersInvocationsAdaptive: datasetSettings() } }],
	},
})

/** 5-minute bucket starts (ISO) covering [start, end) from the GraphQL variables. */
const bucketsInWindow = (variables: Record<string, unknown> | undefined): string[] => {
	const rawStart = variables?.start
	const rawEnd = variables?.end
	const parsedStart = typeof rawStart === "string" ? Date.parse(rawStart) : NaN
	const parsedEnd = typeof rawEnd === "string" ? Date.parse(rawEnd) : NaN
	const start = Number.isNaN(parsedStart)
		? Num.subtract(DateTime.nowUnsafe().epochMilliseconds, Num.multiply(30, 60_000))
		: parsedStart
	const end = Number.isNaN(parsedEnd) ? DateTime.nowUnsafe().epochMilliseconds : parsedEnd
	const out: string[] = []
	for (
		let t = Num.multiply(ceil(Num.divideUnsafe(start, 300_000)), 300_000);
		t < end;
		t = Num.sum(t, 300_000)
	) {
		out.push(Str.replace(".000Z", "Z")(DateTime.formatIso(DateTime.makeUnsafe(t))))
	}
	return out.slice(0, 288)
}

const jitter = (bucket: string, salt: number, max: number) => {
	// Deterministic per (bucket, salt) so repeated polls of a window return identical data.
	const h = createHash("sha256").update(`${bucket}:${salt}`).digest()
	return Num.remainder(h.readUInt16BE(0), max)
}

const httpAnalyticsData = (variables: Record<string, unknown> | undefined) => {
	const zoneTags = Arr.isArray(variables?.zoneTags) ? (variables?.zoneTags as string[]) : []
	const buckets = bucketsInWindow(variables)
	return {
		viewer: {
			zones: Arr.map(zoneTags, (zoneTag, zi) => ({
				zoneTag,
				groups: Arr.flatMap(buckets, (bucket) => [
					{
						count: Num.sum(40, jitter(bucket, zi, 30)),
						avg: { sampleInterval: 10 },
						sum: {
							edgeResponseBytes: Num.sum(800_000, jitter(bucket, Num.sum(zi, 10), 400_000)),
							visits: Num.sum(25, jitter(bucket, Num.sum(zi, 20), 20)),
						},
						dimensions: {
							datetimeFiveMinutes: bucket,
							cacheStatus: "hit",
							edgeResponseStatus: 200,
						},
					},
					{
						count: Num.sum(12, jitter(bucket, Num.sum(zi, 30), 10)),
						avg: { sampleInterval: 10 },
						sum: {
							edgeResponseBytes: Num.sum(300_000, jitter(bucket, Num.sum(zi, 40), 150_000)),
							visits: Num.sum(8, jitter(bucket, Num.sum(zi, 50), 6)),
						},
						dimensions: {
							datetimeFiveMinutes: bucket,
							cacheStatus: "miss",
							edgeResponseStatus: 200,
						},
					},
					{
						count: Num.sum(1, jitter(bucket, Num.sum(zi, 60), 3)),
						avg: { sampleInterval: 10 },
						sum: { edgeResponseBytes: 20_000, visits: 1 },
						dimensions: {
							datetimeFiveMinutes: bucket,
							cacheStatus: "dynamic",
							edgeResponseStatus: 503,
						},
					},
				]),
				latency: Arr.map(buckets, (bucket) => ({
					count: 50,
					quantiles: {
						edgeTimeToFirstByteMsP50: Num.sum(35, jitter(bucket, Num.sum(zi, 70), 20)),
						edgeTimeToFirstByteMsP95: Num.sum(140, jitter(bucket, Num.sum(zi, 80), 80)),
						edgeTimeToFirstByteMsP99: Num.sum(380, jitter(bucket, Num.sum(zi, 90), 200)),
						originResponseDurationMsP50: Num.sum(18, jitter(bucket, Num.sum(zi, 100), 12)),
						originResponseDurationMsP95: Num.sum(95, jitter(bucket, Num.sum(zi, 110), 60)),
						originResponseDurationMsP99: Num.sum(260, jitter(bucket, Num.sum(zi, 120), 150)),
					},
					dimensions: { datetimeFiveMinutes: bucket },
				})),
			})),
		},
	}
}

const workersAnalyticsData = (variables: Record<string, unknown> | undefined) => {
	const buckets = bucketsInWindow(variables)
	return {
		viewer: {
			accounts: [
				{
					invocations: Arr.flatMap(buckets, (bucket) => [
						{
							sum: {
								requests: Num.sum(120, jitter(bucket, 200, 60)),
								errors: jitter(bucket, 210, 4),
								subrequests: 40,
							},
							quantiles: {
								cpuTimeP50: Num.sum(1200, jitter(bucket, 220, 800)),
								cpuTimeP99: Num.sum(8000, jitter(bucket, 230, 4000)),
								durationP50: 0.004,
								durationP99: 0.06,
							},
							dimensions: {
								datetimeFiveMinutes: bucket,
								scriptName: "mock-api-worker",
								status: "success",
							},
						},
						{
							sum: {
								requests: jitter(bucket, 240, 5),
								errors: jitter(bucket, 240, 5),
								subrequests: 0,
							},
							quantiles: {
								cpuTimeP50: 900,
								cpuTimeP99: 5000,
								durationP50: 0.003,
								durationP99: 0.04,
							},
							dimensions: {
								datetimeFiveMinutes: bucket,
								scriptName: "mock-api-worker",
								status: "scriptThrewException",
							},
						},
					]),
				},
			],
		},
	}
}

console.log("[mock-cf] listening on http://127.0.0.1:9781")
