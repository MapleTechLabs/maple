import { Array as Arr, String as Str } from "effect"
import { describe, expect, test } from "vitest"
import type { LastApiTrace } from "../../platform/last-api-trace"
import { shownFor, type ShownInputs } from "./palette"

const SAMPLE_TRACE: LastApiTrace = {
	traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
	method: "POST",
	path: "/internal/query-engine/execute-batch",
	durationMs: 1420,
	status: 200,
}

const DASHBOARD_ID = "018f2b3c-4d5e-6f70-8192-a3b4c5d6e7f8"
const DOGFOOD_SERVICES = ["maple-api", "maple-web"] as const

const inputs = (overrides: Partial<ShownInputs> = {}): ShownInputs => ({
	query: "",
	serviceNames: DOGFOOD_SERVICES,
	dashboards: [],
	favorites: [],
	theme: "dark",
	visibleFlagged: [],
	audience: "operator",
	lastApiTrace: null,
	...overrides,
})

const idsOf = (overrides: Partial<ShownInputs> = {}): ReadonlyArray<string> =>
	Arr.map(shownFor(inputs(overrides)).entries, (entry) => entry.id)

describe("command palette: last API request trace action", () => {
	test("shows the action only when a trace is recorded and the org ingests Maple self-telemetry", () => {
		expect.soft(idsOf({ lastApiTrace: null })).not.toContain("action:inspect-last-api-trace")
		// Customer orgs do not ingest maple-api / maple-web spans, so linking to them would 404.
		expect
			.soft(idsOf({ lastApiTrace: SAMPLE_TRACE, serviceNames: ["checkout", "orders"] }))
			.not.toContain("action:inspect-last-api-trace")
		expect
			.soft(idsOf({ lastApiTrace: SAMPLE_TRACE, serviceNames: [] }))
			.not.toContain("action:inspect-last-api-trace")

		const shown = shownFor(inputs({ lastApiTrace: SAMPLE_TRACE }))
		const entry = Arr.findFirst(shown.entries, (item) => item.id === "action:inspect-last-api-trace")
		expect.soft(entry._tag).toBe("Some")
		if (entry._tag === "Some") {
			expect.soft(entry.value.title).toBe("Inspect trace for last API request")
			expect.soft(entry.value.group).toBe("Actions")
			expect.soft(entry.value.target).toEqual({
				_tag: "Href",
				href: `/traces/${SAMPLE_TRACE.traceId}`,
			})
			expect.soft(entry.value.meta).toEqual({
				path: "/internal/query-engine/execute-batch",
				duration: "1.42s",
				status: 200,
			})
		}
	})

	test("invalidates the shownFor memo cache when lastApiTrace changes or clears", () => {
		const first = shownFor(inputs({ lastApiTrace: SAMPLE_TRACE }))
		const updatedTrace: LastApiTrace = {
			...SAMPLE_TRACE,
			traceId: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
			durationMs: 85,
		}
		const second = shownFor(inputs({ lastApiTrace: updatedTrace }))
		const cleared = shownFor(inputs({ lastApiTrace: null }))

		expect.soft(first).not.toBe(second)
		expect
			.soft(Arr.findFirst(second.entries, (item) => item.id === "action:inspect-last-api-trace"))
			.toMatchObject({
				value: { target: { _tag: "Href", href: "/traces/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } },
			})
		expect
			.soft(Arr.some(cleared.entries, (item) => item.id === "action:inspect-last-api-trace"))
			.toBe(false)
	})
})

describe("command palette: a pasted trace ID", () => {
	test("opens that trace, whatever its case and the space around it", () => {
		const { entries } = shownFor(inputs({ query: ` ${Str.toUpperCase(SAMPLE_TRACE.traceId)}\n` }))
		expect.soft(entries).toHaveLength(1)
		expect.soft(entries[0]).toMatchObject({
			id: "action:open-trace",
			target: { _tag: "Href", href: `/traces/${SAMPLE_TRACE.traceId}` },
		})
	})

	test("leaves a span ID and part of a trace ID to the search", () => {
		expect.soft(idsOf({ query: "00f067aa0ba902b7" })).not.toContain("action:open-trace")
		expect.soft(idsOf({ query: Str.slice(1)(SAMPLE_TRACE.traceId) })).not.toContain("action:open-trace")
	})
})

describe("command palette: settings pages", () => {
	test("finds the migration page by what it does", () => {
		expect(idsOf({ query: "migrate", visibleFlagged: ["/migration"] })).toContain("nav:Migration")
	})

	test("finds the monitors page by its other name", () => {
		expect(idsOf({ query: "uptime checks" })[0]).toBe("nav:Alerts:Uptime")
	})

	test("finds a settings page by name or by what it holds, only once searched", () => {
		expect.soft(idsOf({ query: "keys" })).toContain("settings:keys")
		expect.soft(idsOf({ query: "api keys" })[0]).toBe("settings:keys")
		expect.soft(idsOf({ query: "ingest keys" })[0]).toBe("settings:ingestion")
		expect.soft(idsOf({ query: "settings" })[0]).toBe("nav:/settings")
		expect.soft(Arr.filter(idsOf(), Str.startsWith("settings:"))).toEqual([])

		const mcp = Arr.findFirst(
			shownFor(inputs({ query: "mcp" })).entries,
			(entry) => entry.id === "settings:mcp",
		)
		expect.soft(mcp).toMatchObject({ value: { target: { href: "/mcp" } } })
	})

	test("lists none for an analyst, whose sidebar has no settings", () => {
		const ids = idsOf({ query: "keys", audience: "analyst" })
		expect.soft(Arr.filter(ids, Str.startsWith("settings:"))).toEqual([])
	})
})

describe("command palette: keyword and title ranking", () => {
	test("searching 'trace' surfaces both Traces and Inspect trace for last API request", () => {
		const ids = idsOf({ query: "trace", lastApiTrace: SAMPLE_TRACE })
		expect.soft(ids).toContain("nav:Explore:Traces")
		expect.soft(ids).toContain("action:inspect-last-api-trace")
		expect
			.soft(ids.indexOf("nav:Explore:Traces"))
			.toBeLessThan(ids.indexOf("action:inspect-last-api-trace"))
	})

	test("keyword matches stay visible even when another entry matches by title word-start", () => {
		const ids = idsOf({
			query: "slow",
			lastApiTrace: SAMPLE_TRACE,
			dashboards: [{ id: DASHBOARD_ID, name: "Slow queries", updated_at: "2026-10-01T00:00:00Z" }],
			serviceNames: [...DOGFOOD_SERVICES, "slow-worker"],
		})
		expect.soft(ids).toContain(`dashboard:${DASHBOARD_ID}`)
		expect.soft(ids).toContain("service:slow-worker")
		expect.soft(ids).toContain("action:inspect-last-api-trace")

		// Theme toggle in dark mode has title "Switch to light mode" and keyword "dark".
		const darkIds = idsOf({
			query: "dark",
			theme: "dark",
			serviceNames: ["dark-canary"],
		})
		expect.soft(darkIds).toContain("service:dark-canary")
		expect.soft(darkIds).toContain("action:toggle-theme")
	})

	test("mixed-field queries spanning title and endpoint keywords find the trace action", () => {
		// "trace" & "for" come from title; "execute" & "batch" come from endpoint path keywords.
		expect
			.soft(idsOf({ query: "trace for execute batch", lastApiTrace: SAMPLE_TRACE }))
			.toContain("action:inspect-last-api-trace")
		expect
			.soft(idsOf({ query: "last trace", lastApiTrace: SAMPLE_TRACE }))
			.toContain("action:inspect-last-api-trace")

		const servIds = idsOf({ query: "serv", serviceNames: [] })
		expect.soft(servIds).toContain("nav:Services:All services")
		expect.soft(servIds).toContain("nav:Services:Map")
		expect.soft(servIds).not.toContain("nav:Overview")

		// Typo falls back to fuzzy results when no word-start hits exist.
		expect.soft(idsOf({ query: "trcaes", serviceNames: [] })).toContain("nav:Explore:Traces")
	})
})
