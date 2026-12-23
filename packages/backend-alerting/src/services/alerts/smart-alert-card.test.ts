import { assert, describe, it } from "@effect/vitest"
import { OrgId } from "@maple/domain/http"
import type { SmartAlertsEvidence } from "@maple/domain/smart-alerts-shadow"
import { verifyAlertSeriesChartId } from "@maple/backend-platform/signed-ids"
import { formatWarehouseDateTime } from "@maple/query-engine"
import { Array as Arr, Effect, Schema, String as Str } from "effect"
import {
	NO_SMART_ALERT_CONTEXT,
	buildSmartAlertCard,
	loadSmartAlertContext,
	safeQueryLabel,
	type SmartAlertCardInput,
	type SmartAlertContext,
} from "./smart-alert-card"
import { makeWarehouseStubByContext } from "./alerts-service-test-support"

const MINUTE_MS = Date.UTC(2026, 11, 23, 14, 31)
const OPTIONS = { appBaseUrl: "https://app.maple.test", hmacKey: "test-key" }

const DATABASE: SmartAlertsEvidence = {
	metric: "database p90 latency",
	signal: "database_latency",
	value: 1031,
	unit: "ms",
	baseline: 85.5,
	windowMinutes: 1,
	sampleCount: 734,
}
const FAILING: SmartAlertsEvidence = {
	metric: "request error rate",
	signal: "route_5xx",
	value: 0.042,
	unit: "ratio",
	baseline: 0.001,
	windowMinutes: 1,
	sampleCount: 900,
	target: "route #123",
}
const SLOW: SmartAlertsEvidence = {
	metric: "p95 latency",
	signal: "route_latency",
	value: 1840,
	unit: "ms",
	baseline: 560,
	windowMinutes: 5,
	target: "route #123",
}

const input = (evidence: SmartAlertsEvidence | null, extra: Partial<SmartAlertCardInput> = {}) => ({
	kind: "warn" as const,
	service: "checkout",
	minuteMs: MINUTE_MS,
	severity: "warning" as const,
	evidence,
	fallback: "Latency.",
	...extra,
})

const series = Arr.makeBy(30, (index) => {
	const isNow = index === 29
	return {
		minuteMs: MINUTE_MS - (29 - index) * 60_000,
		calls: 700,
		failures: isNow ? 30 : 0,
		p90Ms: isNow ? 1000 : 85,
		requests: 200,
		requestFailures: isNow ? 8 : 0,
		requestP90Ms: isNow ? 1900 : 240,
	}
})
const contributor = (name: string, blamed = 0) => ({
	name,
	blamed,
	calls: 312,
	failures: 30,
	slowCalls: 300,
	p90Ms: 1240,
	usualP90Ms: 91,
	usualCalls: 5000,
})
const context = (extra: Partial<SmartAlertContext> = {}): SmartAlertContext => ({
	...NO_SMART_ALERT_CONTEXT,
	series,
	...extra,
})

const fieldOf = (card: ReturnType<typeof buildSmartAlertCard>, label: string) =>
	Arr.filter(card.fields, (field) => field.label === label)[0]?.value

const chartOf = (card: ReturnType<typeof buildSmartAlertCard>) => {
	const id = /\/alerts\/chart\/(.+)\.png$/u.exec(card.imageUrl ?? "")?.[1] ?? ""
	return verifyAlertSeriesChartId(decodeURIComponent(id), OPTIONS.hmacKey)
}

describe("a database problem", () => {
	const card = buildSmartAlertCard(
		input(DATABASE),
		context({
			contributors: [contributor("SELECT orders")],
			deploy: { commitSha: "67828c39e04aa", firstSeenMs: MINUTE_MS - 9 * 60_000 },
		}),
		OPTIONS,
	)

	it("says how far off it is, what is slow, what requests felt and what shipped", () => {
		assert.strictEqual(card.title, "\u{1F7E0} checkout: database 12x slower than usual")
		assert.strictEqual(
			card.summary,
			"Database p90 latency is **1,031ms**, usually 85.5ms. Measured over 1m across 734 calls.",
		)
		assert.strictEqual(fieldOf(card, "Request p90"), "240ms → **1,900ms**")
		assert.strictEqual(fieldOf(card, "Request errors"), "0% → **4%**")
		assert.strictEqual(
			fieldOf(card, "Slowest queries"),
			"• `SELECT orders` **1,240ms**, usually 91ms · 312 calls",
		)
		assert.strictEqual(fieldOf(card, "Recent deploy"), "`67828c3` went live 9 minutes before this")
	})

	it("charts the signal, ending on the number the text gives", () => {
		const chart = chartOf(card)
		assert.strictEqual(chart?.values.length, 30)
		assert.strictEqual(chart?.values.at(-1), 1030)
		assert.strictEqual(chart?.usual, 85.5)
	})
})

it("a failing route is named, with the routes and errors behind it", () => {
	const card = buildSmartAlertCard(
		input(FAILING, { kind: "update", severity: "critical" }),
		context({
			contributors: [contributor("POST /orders", 1)],
			errors: [{ type: "TimeoutError", count: 30 }],
		}),
		OPTIONS,
	)
	assert.strictEqual(card.title, "\u{1F534} Update: checkout: 4.2% of requests failing")
	assert.include(card.summary, "on `POST /orders` is **4.2%**, usually 0.1%")
	assert.strictEqual(fieldOf(card, "Failing routes"), "• `POST /orders` **30** of 312 failed")
	assert.strictEqual(fieldOf(card, "Top errors"), "• **30x** `TimeoutError`")
	assert.isUndefined(fieldOf(card, "Request errors"))
	const chart = chartOf(card)
	assert.strictEqual(chart?.unit, "percent")
	assert.strictEqual(chart?.values.at(-1), 4.2)
	assert.strictEqual(chart?.usual, 0.1)
	const failing = card.links[0]?.url ?? ""
	assert.include(decodeURIComponent(failing), '{"key":"http.status_code","value":"500","matchMode":"gte"}')
	// Discord takes no longer URL on a button.
	assert.isBelow(failing.length, 512)
	const spans = buildSmartAlertCard(input({ ...FAILING, signal: "errors" }), context(), OPTIONS)
	assert.include(spans.links[0]?.url ?? "", "hasError=true")
})

describe("one failing operation inside a service", () => {
	const evidence: SmartAlertsEvidence = {
		metric: "operation error rate",
		signal: "operation_errors",
		value: 0.047,
		unit: "ratio",
		baseline: 0.005,
		windowMinutes: 15,
		sampleCount: 722,
		target: "operation #123",
	}

	it("is named, and never reads as failing requests", () => {
		const card = buildSmartAlertCard(
			input(evidence),
			context({ contributors: [contributor("vault.fetchKey", 1), contributor("purchase.verify")] }),
			OPTIONS,
		)
		assert.strictEqual(card.title, "\u{1F7E0} checkout: 4.7% of vault.fetchKey calls failing")
		assert.strictEqual(
			card.summary,
			"Operation error rate on `vault.fetchKey` is **4.7%**, usually 0.5%. Measured over 15m across 722 calls.",
		)
		assert.strictEqual(fieldOf(card, "Request errors"), "0% → **4%**")
		assert.include(fieldOf(card, "Failing operations") ?? "", "• `purchase.verify` **30** of 312 failed")
	})

	it("without its name says so, and shows no hash", () => {
		const card = buildSmartAlertCard(input(evidence), context(), OPTIONS)
		assert.strictEqual(card.title, "\u{1F7E0} checkout: 4.7% of calls to one operation failing")
		assert.notInclude(JSON.stringify(card), "123")
	})
})

it("a service that went silent says for how long", () => {
	const card = buildSmartAlertCard(
		input({
			metric: "request rate",
			signal: "went_silent",
			value: 0,
			unit: "per_minute",
			baseline: 1098,
			windowMinutes: 5,
		}),
		context({ series: Arr.take(series, 25) }),
		OPTIONS,
	)
	assert.strictEqual(card.title, "\u{1F7E0} checkout: no requests for 5 minutes")
	assert.match(card.summary, /^Request rate is \*\*0.*\*\*, usually 1,098/u)
	assert.strictEqual(card.links[0]?.label, "Traces")
})

it("a rate is neither slow nor failing, so its card says neither", () => {
	const card = buildSmartAlertCard(
		input({ metric: "throughput", value: 1200, unit: "per_minute" }),
		context(),
		OPTIONS,
	)
	assert.include(card.title, "checkout: throughput at 1,200")
	assert.strictEqual(card.links[0]?.label, "Traces")
	assert.notInclude(card.links[0]?.url ?? "", "hasError")
	assert.isUndefined(fieldOf(card, "Failing routes"))
	assert.isDefined(fieldOf(card, "Request errors"))
})

it("never shows a route hash it could not resolve", () => {
	const card = buildSmartAlertCard(input(SLOW), context(), OPTIONS)
	assert.strictEqual(card.title, "\u{1F7E0} checkout: requests 3.3x slower than usual")
	assert.notInclude(JSON.stringify(card), "123")
	assert.isUndefined(fieldOf(card, "Request p90"))
})

it("still says what happened with nothing measured or nothing found", () => {
	const unmeasured = buildSmartAlertCard(input(null), NO_SMART_ALERT_CONTEXT, OPTIONS)
	assert.strictEqual(unmeasured.title, "\u{1F7E0} checkout: latency")
	assert.isNull(unmeasured.imageUrl)
	const bare = buildSmartAlertCard(input(DATABASE), NO_SMART_ALERT_CONTEXT, OPTIONS)
	assert.deepStrictEqual(
		Arr.map(bare.fields, (field) => field.label),
		["Severity"],
	)
	assert.isNull(bare.imageUrl)
	assert.isNull(buildSmartAlertCard(input(DATABASE), context(), { ...OPTIONS, hmacKey: null }).imageUrl)
})

it("keeps values in a statement out of the chat", () => {
	const leaks = [
		"SELECT * FROM users WHERE email = 'ada@example.com'",
		"INSERT INTO users (email) VALUES ('ada@example.com')",
		"UPDATE users SET email='ada@example.com'",
	]
	for (const name of ["GET user:ada@example.com", "CALL charge(4242424242424242)"]) {
		assert.match(safeQueryLabel(name), /^(?:GET|CALL)$/u)
	}
	assert.strictEqual(safeQueryLabel("SELECT 'mail from ada' AS x FROM users"), "SELECT users")
	// Where these values end depends on the database, so no table is read after one.
	for (const statement of [
		"SELECT $$from ada$$",
		"SELECT $a$ $b$ from ada $a$",
		String.raw`SELECT 'it\'s from ada'`,
		String.raw`SELECT 'C:\' AS path, ' from ada'`,
		String.raw`SELECT "it\"s from ada"`,
		"SELECT 'cut off from ada",
		"SELECT /* outer /* inner */ ' */ $$foo' from ada$$",
		"SELECT q'[it's from ada]'",
		"SELECT 1--'a\n from ada'",
		"SELECT 1 # it's\n, ' from ada'",
		"SELECT `a'b`, ' from ada'",
	]) {
		assert.strictEqual(safeQueryLabel(statement), "SELECT")
	}
	assert.strictEqual(safeQueryLabel("-- name: Users\nSELECT * FROM `users` # it's ada"), "SELECT users")
	assert.strictEqual(safeQueryLabel(String.raw`UPDATE users SET path = 'C:\ada'`), "UPDATE users")
	assert.strictEqual(safeQueryLabel('SELECT * FROM "users" /* from ada */'), "SELECT users")
	const copy = buildSmartAlertCard(
		input(SLOW),
		context({
			contributors: [contributor("COPY users TO '/private/ada.csv'"), contributor("GET /find?q=ada")],
		}),
		OPTIONS,
	)
	assert.notInclude(JSON.stringify(copy.fields), "ada")
	assert.include(fieldOf(copy, "Slowest routes") ?? "", "`COPY users`")
	assert.include(fieldOf(copy, "Slowest routes") ?? "", "`GET /find`")
	// A cron job's lone database call counts as an operation, so its name is the statement.
	const cron = buildSmartAlertCard(
		input(SLOW),
		context({ contributors: [contributor(leaks[0] ?? "", 1)] }),
		OPTIONS,
	)
	assert.notInclude(JSON.stringify(cron), "ada@")
	assert.include(cron.summary, "on `SELECT users`")
	for (const statement of leaks) {
		assert.notInclude(safeQueryLabel(statement), "ada")
		assert.include(safeQueryLabel(statement), "users")
	}
	assert.strictEqual(safeQueryLabel("SELECT orders"), "SELECT orders")
	assert.strictEqual(safeQueryLabel("findUnique User"), "findUnique User")
})

it("gives a service name too long for a title in full", () => {
	const service = Str.repeat(120)("s")
	const card = buildSmartAlertCard(input(DATABASE, { service }), context(), OPTIONS)
	assert.strictEqual(fieldOf(card, "Service"), `\`${service}\``)
})

describe("reading the context", () => {
	const ORG = Schema.decodeSync(OrgId)("org_card")
	const time = (minutesBefore: number) => formatWarehouseDateTime(MINUTE_MS - minutesBefore * 60_000)
	const version = (commitSha: string, minutesBefore: number) => ({
		commitSha,
		environment: "production",
		firstSeen: time(minutesBefore),
		lastSeen: time(0),
		serviceName: "checkout",
		spanCount: 10,
		errorCount: 0,
		p50LatencyMs: 1,
		p95LatencyMs: 1,
		p99LatencyMs: 1,
		apdexSatisfiedCount: 10,
		apdexToleratingCount: 0,
	})
	const deployOf = (rows: ReadonlyArray<Record<string, unknown>>) =>
		Effect.map(
			loadSmartAlertContext(
				makeWarehouseStubByContext({ smartAlertDeploys: rows }),
				ORG,
				input(DATABASE),
			),
			(loaded) => loaded.deploy?.commitSha ?? null,
		)

	it.effect("names errors by exception type, and leaves out one known only by its message", () =>
		Effect.gen(function* () {
			const row = {
				fingerprintHash: "1",
				serviceName: "checkout",
				exceptionMessage: "ada",
				topFrame: "",
				count: 3,
				affectedServicesCount: 1,
				firstSeen: time(1),
				lastSeen: time(0),
			}
			const loaded = yield* loadSmartAlertContext(
				makeWarehouseStubByContext({
					smartAlertErrors: [
						{ ...row, exceptionType: "TimeoutError", errorLabel: "TimeoutError" },
						{ ...row, exceptionType: "", errorLabel: "/private/ada.csv" },
					],
				}),
				ORG,
				input(FAILING),
			)
			assert.deepStrictEqual(loaded.errors, [{ type: "TimeoutError", count: 3 }])
		}),
	)

	it.effect("names a deploy only when it replaced another version shortly before", () =>
		Effect.gen(function* () {
			assert.strictEqual(yield* deployOf([version("new", 9), version("old", 600)]), "new")
			assert.isNull(yield* deployOf([version("new", 300), version("old", 600)]))
			// The only version seen is a service that just started reporting, not a deploy.
			assert.isNull(yield* deployOf([version("new", 9)]))
		}),
	)
})
