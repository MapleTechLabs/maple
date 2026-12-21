import { Array as Arr } from "effect"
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

const inputs = (overrides: Partial<ShownInputs> = {}): ShownInputs => ({
	query: "",
	serviceNames: [],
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
	test("hides the action when no API trace is recorded and shows it with trace href and meta when present", () => {
		expect.soft(idsOf({ lastApiTrace: null })).not.toContain("action:inspect-last-api-trace")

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

		const targetHrefOf = (shown: ReturnType<typeof shownFor>) =>
			Arr.findFirst(shown.entries, (item) => item.id === "action:inspect-last-api-trace")._tag ===
			"Some"
				? Arr.findFirst(shown.entries, (item) => item.id === "action:inspect-last-api-trace")
				: undefined

		expect.soft(first).not.toBe(second)
		expect.soft(targetHrefOf(second)).toMatchObject({
			value: { target: { _tag: "Href", href: "/traces/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" } },
		})
		expect
			.soft(Arr.some(cleared.entries, (item) => item.id === "action:inspect-last-api-trace"))
			.toBe(false)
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
			serviceNames: ["slow-worker"],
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

	test("multi-word queries match across title and keywords, mid-word noise drops, and typos still fall back", () => {
		expect
			.soft(idsOf({ query: "last trace", lastApiTrace: SAMPLE_TRACE }))
			.toContain("action:inspect-last-api-trace")

		const servIds = idsOf({ query: "serv" })
		expect.soft(servIds).toContain("nav:Services:All services")
		expect.soft(servIds).toContain("nav:Services:Map")
		expect.soft(servIds).not.toContain("nav:Overview")

		// Typo falls back to fuzzy results when no word-start hits exist.
		expect.soft(idsOf({ query: "trcaes" })).toContain("nav:Explore:Traces")
	})
})
