import type { PullRequestFile } from "@maple/domain/http"
import { assert, describe, it } from "vitest"
import { analyzeTelemetry, EMPTY_CATALOG, frameMatchesPath, type TelemetryCatalog } from "./analyze"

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

it("referencesFor", () => {
	// matches whole tokens, behind attr. prefixes, and not inside longer names
	assert.lengthOf(referencesFor("payment.provider", [alert]), 1)
	assert.lengthOf(referencesFor("payments.charged", [dashboard]), 0)
	assert.lengthOf(referencesFor("payments.charged.total", [dashboard]), 1)
	assert.lengthOf(referencesFor("payment", [alert]), 0)

	// reads every string of a stored document
	assert.deepStrictEqual(textsOf({ a: ["x", { b: "y" }], c: 1, d: null }), ["x", "y"])
})

describe("frameMatchesPath", () => {
	it("ties a frame to a file by its directory and name, ignoring the extension", () => {
		assert.isTrue(frameMatchesPath("at charge (/app/dist/payments/charge.js)", "src/payments/charge.ts"))
		assert.isFalse(frameMatchesPath("at handler (/app/dist/users/index.js)", "src/payments/index.ts"))
		assert.isTrue(frameMatchesPath("at x (/app/checkout-flow.js)", "src/web/checkout-flow.ts"))
	})
})

it("analyzeTelemetry", () => {
	{
		// does not count a name quoted in a comment or a log message as added back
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
	}
	{
		// does not cost a log line the pull request moves from another file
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
	}
	{
		// does not cost a multi-line log call moved from another file with different indentation
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/routes/old.ts",
					`@@ -1,5 +1,1 @@\n app.post("/checkout", handler)\n-\tyield* Effect.logInfo(\n-\t\t"connected to postgres",\n-\t)\n-\tyield* Effect.logInfo("kept")`,
				),
				file(
					"src/routes/checkout.ts",
					`@@ -1,1 +1,7 @@\n app.post("/checkout", handler)\n+yield* Effect.logInfo(\n+  "connected to postgres",\n+)\n+yield* Effect.logInfo(\n+  "brand new log",\n+)`,
				),
			],
			catalog: { ...catalog, bytesPerLogRecord: 1_000 },
			sources: [],
			issues: [],
		})
		// Only the new multi-line log call is costed; the moved one is skipped.
		assert.deepStrictEqual(
			Arr.map(telemetry.costNotes, (note) => [note.path, note.line]),
			[["src/routes/checkout.ts", 5]],
		)
	}
	{
		// ignores closing parentheses inside quoted log messages so distinct calls do not cancel out
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/routes/old.ts",
					`@@ -1,4 +1,1 @@\n app.post("/checkout", handler)\n-yield* Effect.logInfo(\n-  "1) Checkout",\n-  { step: "old" },\n-)`,
				),
				file(
					"src/routes/checkout.ts",
					`@@ -1,1 +1,5 @@\n app.post("/checkout", handler)\n+yield* Effect.logInfo(\n+  "1) Checkout",\n+  { step: "new" },\n+)`,
				),
			],
			catalog: { ...catalog, bytesPerLogRecord: 1_000 },
			sources: [],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.costNotes, (note) => [note.path, note.line]),
			[["src/routes/checkout.ts", 2]],
		)
	}
	{
		// ignores closing parentheses in regex literals and preserves newlines inside template literals
		const telemetry = analyzeTelemetry({
			files: [
				file(
					"src/routes/old.ts",
					`@@ -1,5 +1,1 @@\n app.post("/checkout", handler)\n-console.log(/\\)/,\n-  "old")\n-console.log(\`alpha\n-beta\`)`,
				),
				file(
					"src/routes/checkout.ts",
					`@@ -1,1 +1,4 @@\n app.post("/checkout", handler)\n+console.log(/\\)/,\n+  "new")\n+console.log(\`alpha beta\`)`,
				),
			],
			catalog: { ...catalog, bytesPerLogRecord: 1_000 },
			sources: [],
			issues: [],
		})
		assert.deepStrictEqual(
			Arr.map(telemetry.costNotes, (note) => [note.path, note.line]),
			[
				["src/routes/checkout.ts", 2],
				["src/routes/checkout.ts", 4],
			],
		)
	}
	{
		// flags a span name built from a value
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
	}
	{
		// matches a frame's whole directory segment and prefers it over a name-only match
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
	}
})
