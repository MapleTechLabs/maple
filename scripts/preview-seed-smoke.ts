/**
 * `bun scripts/preview-seed-smoke.ts [--skip-seed]`: seed and smoke-test a PR preview.
 *
 * With PREVIEW_SIGNIN_KEY set, first exercises the preview sign-in endpoint, which
 * creates the shared preview reviewer and its org, and seeds that org so reviewers land
 * on data. Otherwise seeds the dev test user's org. Mints a Clerk session (development
 * instance only), seeds demo telemetry through the API, then hits read endpoints that
 * touch Postgres and the warehouse. Any non-2xx or network error exits 1. Tokens are never
 * printed.
 *
 * Env: API_URL, WEB_URL, CLERK_SECRET_KEY, optional PREVIEW_SIGNIN_KEY,
 * PREVIEW_SEED_ORG_ID and PREVIEW_SEED_EMAIL.
 */
import { DateTime, Number as Num, Schema, Array as Arr, String as Str } from "effect"
import { assetScriptsOf, describeBody, isJavaScript, isWorkerMissing } from "./lib/preview-rollout.ts"

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

const CLERK_API = "https://api.clerk.com/v1"
const DEFAULT_EMAIL = "david+clerk_test@gmail.com"
// Keep in step with `PREVIEW_REVIEWER_EMAIL` / `_ORG_NAME` in `PreviewSignInService.ts`.
const PREVIEW_REVIEWER_EMAIL = "preview-reviewer+clerk_test@maple.dev"
const PREVIEW_REVIEWER_ORG_NAME = "Preview"
const TOKEN_TTL_SECONDS = 1800
const HEALTH_DEADLINE_MS = 180_000
const REQUEST_TIMEOUT_MS = 60_000
// The API allows 10 sign-in attempts a minute, so retry well below that.
const SIGN_IN_RETRY_MS = 10_000
const ROLLOUT_RETRY_MS = 5_000

const skipSeed = process.argv.includes("--skip-seed")

const missing = Arr.filter(["API_URL", "WEB_URL", "CLERK_SECRET_KEY"], (name) => !process.env[name])
if (missing.length > 0) {
	console.error(`Missing required env: ${Arr.join(missing, ", ")}`)
	process.exit(2)
}
const apiUrl = Str.replace(/\/+$/, "")(process.env.API_URL!)
const webUrl = Str.replace(/\/+$/, "")(process.env.WEB_URL!)
const secretKey = process.env.CLERK_SECRET_KEY!
if (!Str.startsWith("sk_test_")(secretKey)) {
	console.error("CLERK_SECRET_KEY is not a development key (sk_test_...). Refusing to mint a session.")
	process.exit(2)
}
const previewSignInKey = process.env.PREVIEW_SIGNIN_KEY?.trim() || undefined
const email = process.env.PREVIEW_SEED_EMAIL ?? (previewSignInKey ? PREVIEW_REVIEWER_EMAIL : DEFAULT_EMAIL)

const fail = (message: string): never => {
	console.error(`::error::${message}`)
	process.exit(1)
}

const clerkFetch = async <T>(path: string, init?: RequestInit): Promise<T> => {
	const response = await fetch(`${CLERK_API}${path}`, {
		...init,
		headers: { authorization: `Bearer ${secretKey}`, "content-type": "application/json" },
	})
	if (!response.ok) {
		// Clerk error bodies carry codes and messages, never the secret.
		fail(`Clerk ${init?.method ?? "GET"} ${path} failed: ${response.status} ${await response.text()}`)
	}
	return (await response.json()) as T
}

const timedFetch = (url: string, init?: RequestInit) =>
	fetch(url, { ...init, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) })

const elapsedSince = (startedAt: number) => Num.subtract(DateTime.nowUnsafe().epochMilliseconds, startedAt)

/** Whether another attempt, after the wait before it, still starts inside the deadline. */
const canRetry = (startedAt: number) =>
	Num.sum(elapsedSince(startedAt), ROLLOUT_RETRY_MS) < HEALTH_DEADLINE_MS

/**
 * An API call, sent again while the location that answers has no Worker yet: `/health` can pass at one
 * location before the next has it. No code ran for such a request, so a write is safe to repeat.
 */
const apiFetch = async (path: string, init?: RequestInit) => {
	const startedAt = DateTime.nowUnsafe().epochMilliseconds
	while (true) {
		const response = await timedFetch(`${apiUrl}${path}`, init)
		const text = await response.text()
		if (!isWorkerMissing(text) || !canRetry(startedAt)) return { status: response.status, text }
		console.log(`${path} reached a location without the API Worker, retrying`)
		await Bun.sleep(ROLLOUT_RETRY_MS)
	}
}

// 1. Wait for the API to come up; a fresh Worker can take a moment to route.
const waitForHealth = async () => {
	const startedAt = DateTime.nowUnsafe().epochMilliseconds
	let delayMs = 2_000
	let last = "no attempt"
	while (Num.subtract(DateTime.nowUnsafe().epochMilliseconds, startedAt) < HEALTH_DEADLINE_MS) {
		const outcome = await timedFetch(`${apiUrl}/health`).then(
			(response) => (response.status === 200 ? "ok" : `HTTP ${response.status}`),
			(error: unknown) => `network error: ${String(error)}`,
		)
		if (outcome === "ok") return
		last = outcome
		await Bun.sleep(delayMs)
		delayMs = Num.ReducerMin.combine(Num.multiply(delayMs, 2), 20_000)
	}
	fail(
		`${apiUrl}/health did not return 200 within ${Num.divideUnsafe(HEALTH_DEADLINE_MS, 1000)}s (last: ${last})`,
	)
}

await waitForHealth()
console.log(`API healthy: ${apiUrl}`)

// 2. Preview sign-in: the ticket is discarded, the call provisions the reviewer and its org.
// While a deploy rolls out, a healthy answer can be followed by the placeholder's 503, so retry that.
const previewSignIn = async (key: string) => {
	const startedAt = DateTime.nowUnsafe().epochMilliseconds
	while (true) {
		const response = await apiFetch("/api/auth/preview/sign-in", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: encodeJson({ key }),
		})
		const elapsedMs = Num.subtract(DateTime.nowUnsafe().epochMilliseconds, startedAt)
		const nextAttemptMs = Num.sum(elapsedMs, SIGN_IN_RETRY_MS)
		if (response.status !== 503 || nextAttemptMs >= HEALTH_DEADLINE_MS) return response
		console.log("Preview sign-in returned 503, retrying")
		await Bun.sleep(SIGN_IN_RETRY_MS)
	}
}

if (previewSignInKey) {
	const response = await previewSignIn(previewSignInKey)
	if (response.status !== 200) {
		fail(`Preview sign-in returned ${response.status}: ${describeBody(response.text)}`)
	}
	console.log(`Preview sign-in ready for ${PREVIEW_REVIEWER_EMAIL}`)
}

// 3. A session with an active org: the internal API takes the tenant from the token's org claim.
const users = await clerkFetch<Array<{ id: string }>>(`/users?email_address=${encodeURIComponent(email)}`)
const user = users[0] ?? fail(`No user with email ${email} on this Clerk instance.`)

const resolveOrgId = async (): Promise<string> => {
	if (process.env.PREVIEW_SEED_ORG_ID) return process.env.PREVIEW_SEED_ORG_ID
	const memberships = await clerkFetch<{ data: Array<{ organization: { id: string; name: string } }> }>(
		`/users/${user.id}/organization_memberships?limit=100`,
	)
	// The reviewer is what preview visitors sign in as, so seed the org they land in.
	if (email === PREVIEW_REVIEWER_EMAIL) {
		const preview = memberships.data.find((m) => m.organization.name === PREVIEW_REVIEWER_ORG_NAME)
		return (
			preview?.organization.id ?? fail(`${email} has no "${PREVIEW_REVIEWER_ORG_NAME}" organization.`)
		)
	}
	return memberships.data[0]?.organization.id ?? fail(`${email} is not a member of any organization.`)
}
const orgId = await resolveOrgId()

// `POST /sessions` is testing-only on Clerk and unavailable on production instances.
const session = await clerkFetch<{ id: string }>("/sessions", {
	method: "POST",
	body: encodeJson({ user_id: user.id, active_organization_id: orgId }),
})
const { jwt: token } = await clerkFetch<{ jwt: string }>(`/sessions/${session.id}/tokens`, {
	method: "POST",
	body: encodeJson({ expires_in_seconds: TOKEN_TTL_SECONDS }),
})
console.log(`Session minted for ${email} in org ${orgId}`)

const results: Array<{ name: string; status: string; ok: boolean }> = []

const call = async (name: string, method: "GET" | "POST", path: string, body?: unknown) => {
	const headers = new Headers({ authorization: `Bearer ${token}` })
	if (body !== undefined) headers.set("content-type", "application/json")
	const outcome = await apiFetch(path, {
		method,
		headers,
		...(body !== undefined && { body: encodeJson(body) }),
	}).then(
		// Every call is a known-good request from an org admin, so any 4xx is a regression too.
		(response) => ({
			status: String(response.status),
			ok: response.status >= 200 && response.status < 300,
			text: response.text,
		}),
		(error: unknown) => ({ status: `network error: ${String(error)}`, ok: false, text: "" }),
	)
	results.push({ name: `${method} ${name}`, status: outcome.status, ok: outcome.ok })
	return outcome
}

// 4. Seed. Ingest keys are created on first read, so the GET below provisions them.
if (!skipSeed) {
	const seeded = await call("/internal/demo/seed", "POST", "/internal/demo/seed", { hours: 6 })
	if (seeded.status !== "200") fail(`Demo seed returned ${seeded.status}: ${describeBody(seeded.text)}`)
	console.log(`Seed: ${seeded.text}`)
}

// 5. Smoke reads across Postgres (keys, dashboards, alerts) and the warehouse.
const endTime = DateTime.toDateUtc(DateTime.nowUnsafe())
const startTime = DateTime.toDateUtc(
	DateTime.makeUnsafe(
		Num.subtract(endTime.getTime(), Num.multiply(Num.multiply(Num.multiply(24, 60), 60), 1000)),
	),
)
const window = { start_time: startTime.toISOString(), end_time: endTime.toISOString() }

await call("/v2/ingest_keys", "GET", "/v2/ingest_keys")
await call("/v2/dashboards", "GET", "/v2/dashboards?limit=10")
await call("/v2/alerts/rules", "GET", "/v2/alerts/rules?limit=10")
await call(
	"/v2/services",
	"GET",
	`/v2/services?${new URLSearchParams({ ...window, limit: "10" }).toString()}`,
)
await call("/v2/traces/search", "POST", "/v2/traces/search", { ...window, limit: 10 })
await call("/v2/logs/search", "POST", "/v2/logs/search", { ...window, limit: 10 })

// 6. The sign-in page and every script it loads. Mid-rollout a script can come back as the app's HTML at
// 200, and the page then hangs without an error, so read the page again until all are JavaScript.
const readWebApp = async () => {
	const page = await timedFetch(`${webUrl}/sign-in`)
	const scripts = assetScriptsOf(await page.text())
	if (page.status !== 200 || scripts.length === 0)
		return { status: `${page.status}, ${scripts.length} scripts`, ok: false }
	const served = await Promise.all(
		Arr.map(scripts, async (path) => {
			const script = await timedFetch(`${webUrl}${path}`)
			await script.body?.cancel()
			return script.status === 200 && isJavaScript(script.headers.get("content-type"))
		}),
	)
	const bad = Arr.filter(served, (isServed) => !isServed).length
	return bad === 0
		? { status: `200, ${scripts.length} scripts`, ok: true }
		: { status: `${bad} of ${scripts.length} scripts are not JavaScript`, ok: false }
}

const waitForWebApp = async () => {
	const startedAt = DateTime.nowUnsafe().epochMilliseconds
	while (true) {
		const outcome = await readWebApp().catch((error: unknown) => ({
			status: `network error: ${String(error)}`,
			ok: false,
		}))
		if (outcome.ok || !canRetry(startedAt)) return outcome
		console.log(`Web app not ready (${outcome.status}), retrying`)
		await Bun.sleep(ROLLOUT_RETRY_MS)
	}
}
results.push({ name: `GET ${webUrl}/sign-in`, ...(await waitForWebApp()) })

// Best effort: the session is throwaway, revoke it so it does not linger.
await fetch(`${CLERK_API}/sessions/${session.id}/revoke`, {
	method: "POST",
	headers: { authorization: `Bearer ${secretKey}` },
}).catch(() => undefined)

const width = Num.ReducerMax.combineAll(Arr.map(results, (r) => r.name.length))
console.log(`\n     ${Str.padEnd(width)("Endpoint")}  Status`)
for (const r of results) console.log(`${r.ok ? "ok  " : "FAIL"} ${Str.padEnd(width)(r.name)}  ${r.status}`)

const failed = Arr.filter(results, (r) => !r.ok)
if (failed.length > 0) fail(`${failed.length} preview smoke check(s) failed`)
console.log("\nPreview smoke test passed.")
