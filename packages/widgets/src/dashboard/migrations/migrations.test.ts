import { Array as Arr, Effect, Predicate } from "effect"
import { assert, describe, expect, it } from "vitest"
import { parseStoredDashboard, stampCurrentVersion } from "../parse"
import { CURRENT_DASHBOARD_SCHEMA_VERSION } from "../version"
import { DASHBOARD_MIGRATIONS, detectSchemaVersion, migrateToLatest } from "./index"

/** A minimal but complete v1 document, as a pre-versioning row would be stored. */
const legacyDocument = {
	id: "3f1b7c62-5a1e-4d0f-9a3b-6c2e8d4f1a90",
	name: "Legacy board",
	timeRange: { type: "relative", value: "1h" },
	widgets: [
		{
			id: "widget-1",
			visualization: "chart",
			dataSource: {
				endpoint: "custom_query_builder_timeseries",
				params: { queries: [{ id: "a", name: "A", dataSource: "traces", aggregation: "count" }] },
			},
			display: { title: "Requests" },
			layout: { x: 0, y: 0, w: 6, h: 4 },
		},
	],
	createdAt: "2026-01-01T00:00:00.000Z",
	updatedAt: "2026-01-01T00:00:00.000Z",
}

/**
 * A v1 document carrying a value in each of the three fields v2 closes that is
 * outside the closed set — the shape the migration exists to rescue.
 */
const looseDocument = {
	...legacyDocument,
	widgets: [
		{
			...legacyDocument.widgets[0],
			visualization: "sankey",
			dataSource: {
				endpoint: "custom_query_builder_timeseries",
				params: { queries: [{ id: "a", name: "A", dataSource: "traces", aggregation: "count" }] },
				transform: {
					reduceToValue: { field: "value", aggregate: "median" },
					sortBy: { field: "value", direction: "descending" },
				},
			},
		},
	],
}

const parse = (payload: unknown) => Effect.runSync(parseStoredDashboard(payload))

const firstWidget = (document: Record<string, unknown>): Record<string, unknown> => {
	const widgets = document.widgets
	if (!Arr.isArray(widgets)) throw new Error("expected widgets to be an array")
	const [widget] = widgets
	if (!Predicate.isObject(widget)) throw new Error("expected a widget object")
	return widget
}

it("the migration chain", () => {
	// A one-time backfill upgraded v2 to v3. The chain stops at v2 and must
	// stay contiguous from v1 so no document skips a migration.
	// is contiguous from 1
	let expected = 1
	for (const migration of DASHBOARD_MIGRATIONS) {
		expect.soft(migration.from).toBe(expected)
		expect.soft(migration.to).toBe(expected + 1)
		expected = migration.to
	}
	expect.soft(expected).toBeLessThanOrEqual(CURRENT_DASHBOARD_SCHEMA_VERSION)

	// Run idempotence over the *loose* document too: a step that coerces is only
	// idempotent if its output is already a member of the set it coerces into,
	// and a clean fixture cannot tell the difference.
	// is idempotent at every step
	for (const migration of DASHBOARD_MIGRATIONS) {
		for (const fixture of [legacyDocument, looseDocument]) {
			const once = migration.migrate(fixture)
			expect.soft(migration.migrate(once)).toEqual(once)
		}
	}

	// migrateToLatest is idempotent
	for (const fixture of [legacyDocument, looseDocument]) {
		const once = migrateToLatest(fixture)
		expect.soft(migrateToLatest(once)).toEqual(once)
	}

	// turns a non-object payload into an empty current document instead of throwing
	for (const payload of [null, undefined, 42, "nope", []]) {
		expect.soft(migrateToLatest(payload)).toEqual({ schemaVersion: CURRENT_DASHBOARD_SCHEMA_VERSION })
	}
})

describe("the v1 -> v2 step", () => {
	it("coerces each closed field to the value the old build already behaved as", () => {
		{
			const widget = firstWidget(migrateToLatest(looseDocument))

			expect.soft(widget.visualization).toBe("chart")

			const dataSource = widget.dataSource
			expect.soft(dataSource).toMatchObject({
				transform: {
					reduceToValue: { field: "value", aggregate: "first" },
					// `applyTransform` tests `=== "desc"`, so "descending" already sorted
					// ascending — coercing to "asc" is what preserves the rendering.
					sortBy: { field: "value", direction: "asc" },
				},
			})
		}
		{
			// leaves values that are already in the closed set alone
			const widget = firstWidget(
				migrateToLatest({
					...legacyDocument,
					widgets: [
						{
							...legacyDocument.widgets[0],
							visualization: "heatmap",
							dataSource: {
								endpoint: "custom_query_builder_breakdown",
								transform: {
									reduceToValue: { field: "value", aggregate: "max" },
									sortBy: { field: "value", direction: "desc" },
								},
							},
						},
					],
				}),
			)

			expect.soft(widget.visualization).toBe("heatmap")
			expect.soft(widget.dataSource).toMatchObject({
				transform: {
					reduceToValue: { aggregate: "max" },
					sortBy: { direction: "desc" },
				},
			})
		}
		{
			// carries params byte-for-byte rather than rewriting them
			const widget = firstWidget(migrateToLatest(looseDocument))
			const dataSource = widget.dataSource
			if (typeof dataSource !== "object" || dataSource === null)
				throw new Error("expected a dataSource")

			const [looseWidget] = looseDocument.widgets
			assert.isDefined(looseWidget)
			expect(dataSource).toHaveProperty("params", looseWidget.dataSource.params)
		}
	})

	// The case that makes this migration more than a rename: `line`/`bar`/`area`
	// are panel types v1 allowed to be stored in `visualization`, and folding
	// them to "chart" without recording which one would turn every stored bar and
	// area widget into a line chart.
	it("folds panel types into chart and preserves their chart ids", () => {
		for (const [panel, chartId] of [
			["line", "query-builder-line"],
			["bar", "query-builder-bar"],
			["area", "query-builder-area"],
		] as const) {
			const widget = firstWidget(
				migrateToLatest({
					...legacyDocument,
					widgets: [
						{ ...legacyDocument.widgets[0], visualization: panel, display: { title: "T" } },
					],
				}),
			)

			expect.soft(widget.visualization, String(panel)).toBe("chart")
			expect.soft(widget.display, String(panel)).toEqual({ title: "T", chartId })
		}
	})

	it("never overwrites a chartId the widget already has", () => {
		const widget = firstWidget(
			migrateToLatest({
				...legacyDocument,
				widgets: [
					{
						...legacyDocument.widgets[0],
						visualization: "area",
						display: { chartId: "gradient-area" },
					},
				],
			}),
		)

		expect.soft(widget.display).toEqual({ chartId: "gradient-area" })

		// leaves a document whose widgets are not an array for decode to reject
		const broken = { ...legacyDocument, widgets: "not an array" }
		expect.soft(migrateToLatest(broken).widgets).toBe("not an array")
		expect.soft(parse(broken)._tag).toBe("Rejected")
	})
})

it("detectSchemaVersion", () => {
	// reads an absent schemaVersion as version 1
	expect.soft(detectSchemaVersion(legacyDocument)).toBe(1)
	expect.soft(detectSchemaVersion({})).toBe(1)

	// reads a declared version
	expect.soft(detectSchemaVersion({ ...legacyDocument, schemaVersion: 2 })).toBe(2)

	// falls back to 1 for a non-object, or a version this build does not know
	expect.soft(detectSchemaVersion(null)).toBe(1)
	expect.soft(detectSchemaVersion([])).toBe(1)
	expect.soft(detectSchemaVersion({ schemaVersion: "2" })).toBe(1)
	expect.soft(detectSchemaVersion({ schemaVersion: 99 })).toBe(1)
})

describe("migrateToLatest with a document from a newer build", () => {
	// The rollback case. `detectSchemaVersion` reads an unknown version as 1, so
	// without a guard the document is run through the entire chain as though it
	// were the oldest shape and then stamped as current — decode fails either
	// way, but stamped, the next writer persists the lie and the original
	// version is gone. Failing to read is recoverable; corrupting is not.
	const fromTheFuture = { ...legacyDocument, schemaVersion: 99, widgets: [] }

	it("returns it untouched rather than restamping it downward", () => {
		expect.soft(migrateToLatest(fromTheFuture)).toEqual(fromTheFuture)

		// `migrateToLatest` stamps the version it actually REACHED, which is where the
		// chain ends (2), not the current version (3).
		// stamps the version the chain actually reached
		const chainEnd = DASHBOARD_MIGRATIONS[DASHBOARD_MIGRATIONS.length - 1]?.to ?? 1
		expect.soft(migrateToLatest(legacyDocument).schemaVersion).toBe(chainEnd)
	})
})

describe("parseStoredDashboard", () => {
	it("rejects a structurally corrupt document instead of half-decoding it", () => {
		const outcome = parse({ ...legacyDocument, widgets: [{ id: "broken" }] })

		expect(outcome._tag).toBe("Rejected")
		if (outcome._tag !== "Rejected") return
		// The issue names the offending path so a 503 is diagnosable from logs.
		expect(outcome.issue).not.toBe("")
	})

	it("rejects a non-object payload", () => {
		expect(parse(null)._tag).toBe("Rejected")
		expect(parse("nope")._tag).toBe("Rejected")
	})
})

describe("stampCurrentVersion", () => {
	it("produces a document that decodes and round-trips its stamp", () => {
		const stamped = stampCurrentVersion({
			...legacyDocument,
			widgets: [{ ...legacyDocument.widgets[0], dataSource: { kind: "static" } }],
		})
		const outcome = parse(stamped)

		expect(outcome._tag).toBe("Decoded")
		if (outcome._tag !== "Decoded") return
		expect(outcome.fromVersion).toBe(CURRENT_DASHBOARD_SCHEMA_VERSION)
		expect(outcome.document.schemaVersion).toBe(CURRENT_DASHBOARD_SCHEMA_VERSION)
	})
})

describe("the v1 -> v2 step recurses into display.sparkline.dataSource", () => {
	// The sparkline embeds a FULL v1 data source, open transform included. Left
	// unclosed, one legacy value there kept the whole document undecodable under
	// v2/v3 — and the writable path then refused the entire dashboard.
	const sparklineDocument = {
		...legacyDocument,
		widgets: [
			{
				...legacyDocument.widgets[0],
				display: {
					title: "Requests",
					sparkline: {
						enabled: true,
						dataSource: {
							endpoint: "custom_query_builder_timeseries",
							params: {
								queries: [{ id: "a", name: "A", dataSource: "traces", aggregation: "count" }],
							},
							transform: {
								reduceToValue: { field: "value", aggregate: "median" },
								sortBy: { field: "value", direction: "descending" },
							},
						},
					},
				},
			},
		],
	}

	it("closes the sparkline's open transform values and is idempotent on the sparkline too", () => {
		const display = firstWidget(migrateToLatest(sparklineDocument)).display
		expect.soft(display).toMatchObject({
			sparkline: {
				dataSource: {
					transform: {
						reduceToValue: { field: "value", aggregate: "first" },
						sortBy: { field: "value", direction: "asc" },
					},
				},
			},
		})

		for (const migration of DASHBOARD_MIGRATIONS) {
			const once = migration.migrate(sparklineDocument)
			expect.soft(migration.migrate(once)).toEqual(once)
		}
	})
})
