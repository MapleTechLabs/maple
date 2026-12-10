import { at } from "../../../testing/indexed"
import type { PullRequestFile } from "@maple/domain/http"
import { assert, describe, it } from "vitest"
import { analyzeTelemetry, EMPTY_CATALOG, frameMatchesPath, type TelemetryCatalog } from "./analyze"
import { emittedNames, parsePatch } from "./diff"
import { referencesFor, textsOf, type ReferenceSource } from "./references"
import { Array as Arr } from "effect"

const file = (path: string, patch: string): PullRequestFile => ({
	path,
	previousPath: null,
	status: "modified",
	additions: 1,
	deletions: 1,
	patch,
})

const catalog: TelemetryCatalog = {
	...EMPTY_CATALOG,
	windowDays: 7,
	operations: [
		{ service: "api", spanName: "POST /checkout", count: 70_000, errorCount: 700, p95Ms: 320 },
		{ service: "api", spanName: "Payments.charge", count: 7_000, errorCount: 0, p95Ms: 90 },
	],
	attributeKeys: new Map([
		["http.route", 1_400_000],
		["payment.provider", 7_000],
	]),
	metricNames: new Map([["payments.charged", 2_100]]),
}

const alert: ReferenceSource = {
	kind: "alert",
	id: "rule-1",
	name: "Checkout by provider",
	texts: ["payment.provider = 'stripe'", "traces"],
}
const dashboard: ReferenceSource = {
	kind: "dashboard",
	id: "dash-1",
	name: "Payments",
	texts: ["attr.payments.charged.total", "Payments.charge"],
}

describe("parsePatch", () => {
	it("numbers added lines on the new side and anchors removals where they happened", () => {
		const lines = parsePatch("@@ -10,3 +20,3 @@\n a\n-b\n+c\n d")
		assert.deepStrictEqual(
			Arr.map(lines, (line) => [line.kind, line.newLine]),
			[
				["ctx", 20],
				["del", 21],
				["add", 21],
				["ctx", 22],
			],
		)
	})
})

describe("emittedNames", () => {
	it("classifies span, metric and attribute names by the call they are in", () => {
		assert.deepStrictEqual(
			Arr.map(
				emittedNames(`Effect.withSpan("Payments.charge"), Metric.counter("payments.charged")`, ""),
				(name) => [name.kind, name.value],
			),
			[
				["span", "Payments.charge"],
				["metric", "payments.charged"],
			],
		)
		assert.deepStrictEqual(
			Arr.map(
				emittedNames(`	"payment.provider": provider,`, "yield* Effect.annotateCurrentSpan({"),
				(name) => name.value,
			),
			["payment.provider"],
		)
		assert.deepStrictEqual(emittedNames(`const label = "payment.provider"`, ""), [])
	})
})

describe("referencesFor", () => {
	it("does not match a route inside a longer route", () => {
		const routes: ReferenceSource = {
			kind: "dashboard",
			id: "d",
			name: "d",
			texts: ["GET /checkout/confirm"],
		}
		assert.lengthOf(referencesFor("/checkout", [routes]), 0)
		assert.lengthOf(referencesFor("/checkout/confirm", [routes]), 1)
	})

	it("matches whole tokens, behind attr. prefixes, and not inside longer names", () => {
		assert.lengthOf(referencesFor("payment.provider", [alert]), 1)
		assert.lengthOf(referencesFor("payments.charged", [dashboard]), 0)
		assert.lengthOf(referencesFor("payments.charged.total", [dashboard]), 1)
		assert.lengthOf(referencesFor("payment", [alert]), 0)
	})

	it("reads every string of a stored document", () => {
		assert.deepStrictEqual(textsOf({ a: ["x", { b: "y" }], c: 1, d: null }), ["x", "y"])
	})
})

describe("frameMatchesPath", () => {
	it("reads a file name with regex characters literally", () => {
		assert.isFalse(frameMatchesPath("at x (/s.js)", "apps/web/src/routes/[...slug].tsx"))
		assert.isTrue(frameMatchesPath("at x (/app/[...slug].js)", "apps/web/src/routes/[...slug].tsx"))
		assert.isFalse(frameMatchesPath("at x (/app/other.js)", "src/c++module.ts"))
	})

	it("ties a frame to a file by its directory and name, ignoring the extension", () => {
		assert.isTrue(frameMatchesPath("at charge (/app/dist/payments/charge.js)", "src/payments/charge.ts"))
		assert.isFalse(frameMatchesPath("at handler (/app/dist/users/index.js)", "src/payments/index.ts"))
		assert.isTrue(frameMatchesPath("at x (/app/checkout-flow.js)", "src/web/checkout-flow.ts"))
	})
})

describe("analyzeTelemetry", () => {
	it("reports a removed name an alert reads as a contract break", () => {
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/payments/charge.ts",
					`@@ -1,3 +1,2 @@\n Effect.withSpan("Payments.charge")\n-span.setAttribute("payment.provider", p)\n+span.setAttribute("provider", p)`,
				),
			],
			catalog,
			sources: [alert, dashboard],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.contractBreaks, (item) => [item.name, item.kind, item.line, item.perDay]),
			[["payment.provider", "attribute", 2, 1_000]],
		)
		assert.deepStrictEqual(
			Arr.map(at(telemetry.contractBreaks, 0).references, (ref) => ref.id),
			["rule-1"],
		)
		assert.deepStrictEqual(
			Arr.map(telemetry.added, (item) => item.name),
			[],
		)
	})

	// #1308: moving a fetch option matched the HTTP client span `POST` and two alerts that read it.
	it("ignores a removed literal that is not handed to the telemetry API", () => {
		const withPost: TelemetryCatalog = {
			...catalog,
			operations: [
				...catalog.operations,
				{ service: "web", spanName: "POST", count: 7_000, errorCount: 0, p95Ms: 40 },
			],
		}
		const reader: ReferenceSource = {
			kind: "alert",
			id: "rule-2",
			name: "API key created",
			texts: ["POST"],
		}
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/flush.ts",
					`@@ -1,3 +1,3 @@\n const init = {\n-\tmethod: "POST",\n+\tkeepalive: true,\n }`,
				),
			],
			catalog: withPost,
			sources: [reader],
			issues: [],
		})
		assert.lengthOf(telemetry.removed, 0)
		assert.lengthOf(telemetry.contractBreaks, 0)
	})

	// #1817: deleting a hard-coded OTLP test payload was held as removing `service.name`.
	const otlpCatalog: TelemetryCatalog = {
		...catalog,
		attributeKeys: new Map([
			["service.name", 98_700_000],
			["http.response.status_code", 18_900_000],
		]),
	}
	const statusAlert: ReferenceSource = {
		kind: "alert",
		id: "rule-3",
		name: "High error rate",
		texts: ["service.name = 'api' AND http.response.status_code >= 500"],
	}
	const otlpPayloadPatch = Arr.join(
		[
			"@@ -123,24 +121,0 @@ export const SaveFramework = Command.define(",
			"-const testEventPayload = (now: number, traceId: string, spanId: string) => ({",
			"-\tresourceSpans: [",
			"-\t\t{",
			"-\t\t\tresource: {",
			"-\t\t\t\tattributes: [",
			'-\t\t\t\t\t{ key: "service.name", value: { stringValue: "maple-onboarding-test" } },',
			'-\t\t\t\t\t{ key: "deployment.environment", value: { stringValue: "development" } },',
			"-\t\t\t\t],",
			"-\t\t\t},",
			"-\t\t\tscopeSpans: [",
			"-\t\t\t\t{",
			"-\t\t\t\t\tspans: [",
			"-\t\t\t\t\t\t{",
			"-\t\t\t\t\t\t\tattributes: [",
			'-\t\t\t\t\t\t\t\t{ key: "http.route", value: { stringValue: "/maple/test-event" } },',
			'-\t\t\t\t\t\t\t\t{ key: "http.response.status_code", value: { intValue: 200 } },',
			"-\t\t\t\t\t\t\t],",
			"-\t\t\t\t\t\t},",
			"-\t\t\t\t\t],",
			"-\t\t\t\t},",
			"-\t\t\t],",
			"-\t\t},",
			"-\t],",
			"-})",
		],
		"\n",
	)

	it("ignores attribute keys inside a removed OTLP payload literal", () => {
		const telemetry = analyzeTelemetry({
			files: [file("apps/web/src/page/settings/ingestion/command.ts", otlpPayloadPatch)],
			catalog: otlpCatalog,
			sources: [statusAlert],
			issues: [],
		})
		assert.lengthOf(telemetry.removed, 0)
		assert.lengthOf(telemetry.contractBreaks, 0)
	})

	it("ignores an OTLP payload key written on the line after `key:`", () => {
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/payload.ts",
					'@@ -1,5 +1,0 @@\n-attributes: [\n-\t{\n-\t\tkey:\n-\t\t\t"http.response.status_code",\n-\t\tvalue: { intValue: 200 } },',
				),
			],
			catalog: otlpCatalog,
			sources: [statusAlert],
			issues: [],
		})
		assert.lengthOf(telemetry.removed, 0)
	})

	it("reports a removed attribute call, but never a universal resource key", () => {
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/http/middleware.ts",
					`@@ -1,2 +1,0 @@\n-span.setAttribute("service.name", name)\n-span.setAttribute("http.response.status_code", status)`,
				),
			],
			catalog: otlpCatalog,
			sources: [statusAlert],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.contractBreaks, (item) => [item.name, item.kind]),
			[["http.response.status_code", "attribute"]],
		)
	})

	it("still reports a resource key a service sets by hand", () => {
		const telemetry = analyzeTelemetry({
			files: [file("src/telemetry.ts", `@@ -1,1 +1,0 @@\n-span.setAttribute("service.namespace", ns)`)],
			catalog: { ...catalog, attributeKeys: new Map([["service.namespace", 7_000]]) },
			sources: [{ kind: "alert", id: "rule-4", name: "By namespace", texts: ["service.namespace"] }],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.contractBreaks, (item) => item.name),
			["service.namespace"],
		)
	})

	it("ignores mock and lab data", () => {
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"apps/web/src/lab/spans.ts",
					`@@ -1,1 +1,0 @@\n-span.setAttribute("payment.provider", p)`,
				),
				file("src/payments.mock.ts", `@@ -1,1 +1,0 @@\n-span.setAttribute("payment.provider", p)`),
			],
			catalog,
			sources: [alert],
			issues: [],
		})
		assert.lengthOf(telemetry.contractBreaks, 0)
	})

	it("reports a removed span name, under the kind production knows it by", () => {
		const telemetry = analyzeTelemetry({
			files: [file("src/payments/charge.ts", `@@ -1,1 +1,0 @@\n-Effect.withSpan("Payments.charge")`)],
			catalog,
			sources: [dashboard],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.contractBreaks, (item) => [item.name, item.kind]),
			[["Payments.charge", "span"]],
		)
	})

	it("does not report a name the pull request adds back elsewhere", () => {
		const telemetry = analyzeTelemetry({
			files: [
				file("src/a.ts", `@@ -1,1 +1,0 @@\n-span.setAttribute("payment.provider", p)`),
				file("src/b.ts", `@@ -1,0 +1,1 @@\n+span.setAttribute("payment.provider", p)`),
			],
			catalog,
			sources: [alert],
			issues: [],
		})
		assert.lengthOf(telemetry.contractBreaks, 0)
		assert.lengthOf(telemetry.removed, 0)
	})

	it("does not count a name quoted in a comment or a log message as added back", () => {
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/a.ts",
					`@@ -1,1 +1,2 @@\n-span.setAttribute("payment.provider", p)\n+// was "payment.provider"\n+console.log("payment.provider", p)`,
				),
			],
			catalog,
			sources: [alert],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.contractBreaks, (item) => item.name),
			["payment.provider"],
		)
	})

	it("ignores tests and docs", () => {
		const telemetry = analyzeTelemetry({
			files: [file("src/a.test.ts", `@@ -1,1 +1,0 @@\n-span.setAttribute("payment.provider", p)`)],
			catalog,
			sources: [alert],
			issues: [],
		})
		assert.lengthOf(telemetry.contractBreaks, 0)
	})

	it("weighs a file by the production operations it names, routes included", () => {
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/routes/checkout.ts",
					`@@ -1,1 +1,2 @@\n app.post("/checkout", handler)\n+console.log("charging", order)`,
				),
			],
			catalog: { ...catalog, bytesPerLogRecord: 1_000 },
			sources: [],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.hotFiles, (hot) => [hot.path, hot.perDay]),
			[["src/routes/checkout.ts", 10_000]],
		)
		assert.deepStrictEqual(telemetry.services, ["api"])
		assert.deepStrictEqual(
			Arr.map(telemetry.costNotes, (note) => [note.kind, note.gbPerMonth]),
			[["log", 0.3]],
		)
	})

	it("does not cost a log line the pull request moves from another file", () => {
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/routes/old.ts",
					`@@ -1,3 +1,1 @@\n app.post("/checkout", handler)\n-	console.log("connected", host)\n-	console.log("ready")`,
				),
				file(
					"src/routes/checkout.ts",
					`@@ -1,1 +1,4 @@\n app.post("/checkout", handler)\n+console.log("connected", host)\n+console.log("ready")\n+console.log("ready")`,
				),
			],
			catalog: { ...catalog, bytesPerLogRecord: 1_000 },
			sources: [],
			issues: [],
		})
		// The second "ready" was not there before, so it is still new.
		assert.deepStrictEqual(
			Arr.map(telemetry.costNotes, (note) => [note.path, note.line]),
			[["src/routes/checkout.ts", 4]],
		)
	})

	const costedLines = (files: ReadonlyArray<PullRequestFile>) =>
		Arr.map(
			analyzeTelemetry({
				files,
				catalog: { ...catalog, bytesPerLogRecord: 1_000 },
				sources: [],
				issues: [],
			}).costNotes,
			(note) => [note.path, note.line],
		)

	it("does not cost a log line moved out of a file the pull request deletes", () => {
		assert.deepStrictEqual(
			costedLines([
				file(
					"src/routes/old.ts",
					`@@ -1,2 +0,0 @@\n-console.log("connected", host)\n-console.log("ready")`,
				),
				file(
					"src/routes/checkout.ts",
					`@@ -1,1 +1,3 @@\n app.post("/checkout", handler)\n+console.log("connected", host)\n+console.log("ready")`,
				),
			]),
			[],
		)
	})

	it("costs an extra copy of a moved log line even after a quiet file took the move", () => {
		assert.deepStrictEqual(
			costedLines([
				file("src/routes/old.ts", `@@ -1,1 +0,0 @@\n-console.log("ready")`),
				file("src/quiet.ts", `@@ -1,0 +1,1 @@\n+console.log("ready")`),
				file(
					"src/routes/checkout.ts",
					`@@ -1,1 +1,2 @@\n app.post("/checkout", handler)\n+console.log("ready")`,
				),
			]),
			[["src/routes/checkout.ts", 2]],
		)
	})

	it("does not pair two different multi-line log calls by their opening line", () => {
		assert.deepStrictEqual(
			costedLines([
				file("src/routes/old.ts", `@@ -1,3 +0,0 @@\n-console.warn(\n-	"retrying",\n-)`),
				file(
					"src/routes/checkout.ts",
					`@@ -1,1 +1,4 @@\n app.post("/checkout", handler)\n+console.warn(\n+	"charging every order",\n+)`,
				),
			]),
			[["src/routes/checkout.ts", 2]],
		)
	})

	it("flags a span name built from a value", () => {
		const telemetry = analyzeTelemetry({
			files: [file("src/a.ts", "@@ -1,0 +1,1 @@\n+Effect.withSpan(`charge ${userId}`)")],
			catalog,
			sources: [],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.costNotes, (note) => note.kind),
			["span_name"],
		)
	})

	it("links open issues whose top frame is in a changed file", () => {
		const telemetry = analyzeTelemetry({
			files: [file("src/payments/charge.ts", "@@ -1,1 +1,1 @@\n-a\n+b")],
			catalog,
			sources: [],
			issues: [
				{
					id: "issue-1",
					fingerprintHash: "123",
					title: "TypeError: x is undefined",
					service: "api",
					topFrame: "at charge (/app/payments/charge.js)",
					occurrences: 40,
					lastSeenAt: 1,
				},
			],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.linkedIssues, (issue) => [issue.issueId, issue.path]),
			[["issue-1", "src/payments/charge.ts"]],
		)
	})

	it("does not link a service's issues to the bundle entry file every frame names", () => {
		const issue = (id: string, service: string, topFrame: string) => ({
			id,
			fingerprintHash: id,
			title: `Error ${id}`,
			service,
			topFrame,
			occurrences: 100,
			lastSeenAt: 1,
		})
		const telemetry = analyzeTelemetry({
			files: [
				file("apps/api/src/worker-app.ts", "@@ -1,1 +1,1 @@\n-a\n+b"),
				file("src/payments/charge.ts", "@@ -1,1 +1,1 @@\n-a\n+b"),
			],
			catalog,
			sources: [],
			issues: [
				...Arr.map(["a", "b", "c", "d", "e", "f"], (id) =>
					issue(id, "api-v2", "at Object.fetch (worker-app.js:1:52311)"),
				),
				issue("charge", "payments", "at charge (/app/payments/charge.js)"),
			],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.linkedIssues, (linked) => [linked.issueId, linked.path]),
			[["charge", "src/payments/charge.ts"]],
		)
	})

	it("matches a frame's whole directory segment and prefers it over a name-only match", () => {
		const linked = (files: ReadonlyArray<string>, topFrame: string) =>
			Arr.map(
				analyzeTelemetry({
					files: Arr.map(files, (path) => file(path, "@@ -1,1 +1,1 @@\n-a\n+b")),
					catalog,
					sources: [],
					issues: Arr.map(["a", "b", "c", "d", "e"], (id) => ({
						id,
						fingerprintHash: id,
						title: `Error ${id}`,
						service: "shop",
						topFrame,
						occurrences: 10,
						lastSeenAt: 1,
					})),
				}).linkedIssues,
				(issue) => issue.path,
			)
		// Matched by name only, `public-api` not being `api`: the bundle entry, so unlinked.
		assert.deepStrictEqual(
			linked(["src/api/worker-app.ts"], "at f (/dist/public-api/worker-app.js:1:9)"),
			[],
		)
		// The `orders` file is named with its directory, so it is chosen and kept.
		assert.deepStrictEqual(
			linked(
				["src/admin/checkout.ts", "src/orders/checkout.ts"],
				"at f (/dist/orders/checkout.js:4:2)",
			),
			Array(5).fill("src/orders/checkout.ts"),
		)
	})

	it("keeps a service's issues whose frames name the changed file's directory", () => {
		const telemetry = analyzeTelemetry({
			files: [file("src/orders/checkout.ts", "@@ -1,1 +1,1 @@\n-a\n+b")],
			catalog,
			sources: [],
			issues: Arr.map(["a", "b", "c", "d", "e"], (id, i) => ({
				id,
				fingerprintHash: id,
				title: `Error ${id}`,
				service: "orders",
				topFrame: `at step${i} (/app/dist/orders/checkout.js:${10 * (i + 1)}:5)`,
				occurrences: 10,
				lastSeenAt: 1,
			})),
		})
		assert.lengthOf(telemetry.linkedIssues, 5)
	})
})
