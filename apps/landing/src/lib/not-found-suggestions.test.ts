import { describe, expect, it } from "vitest"
import {
	type NotFoundCandidate,
	parseNotFoundCandidates,
	suggestNotFoundRoutes,
} from "./not-found-suggestions"

const ROUTES: ReadonlyArray<NotFoundCandidate> = [
	{
		href: "/docs/alerting/alert-rules",
		title: "Alert rules: thresholds, SQL, and replays",
		section: "Docs",
	},
	{ href: "/docs/reference/prometheus", title: "Prometheus and PromQL reference", section: "Docs" },
	{ href: "/docs/self-hosting/deploy", title: "Self-hosting deployment", section: "Docs" },
	{ href: "/features/ai-mcp-integration", title: "AI and MCP integration", section: "Features" },
	{ href: "/compare/datadog", title: "Maple vs Datadog", section: "Compare" },
	{ href: "/pricing", title: "Pricing", section: "Maple" },
]

describe("suggestNotFoundRoutes", () => {
	it("finds moved doc pages from flattened paths", () => {
		const matches = suggestNotFoundRoutes("/docs/alert-rules", ROUTES)
		expect(matches[0]?.href).toBe("/docs/alerting/alert-rules")
	})

	it("matches prefixes, typos, and markdown twin suffixes", () => {
		expect(suggestNotFoundRoutes("/docs/promql.md", ROUTES)[0]?.href).toBe("/docs/reference/prometheus")
		expect(suggestNotFoundRoutes("/pricng", ROUTES)[0]?.href).toBe("/pricing")
		expect(suggestNotFoundRoutes("/ja/compare/datadog-alt", ROUTES)[0]?.href).toBe("/compare/datadog")
	})

	it("returns nothing for unrelated paths", () => {
		expect(suggestNotFoundRoutes("/totally-unknown-xyz-999", ROUTES)).toEqual([])
	})

	it("parses valid candidates and drops malformed entries safely", () => {
		const raw = JSON.stringify([
			{ href: "/pricing", title: "Pricing", section: "Maple" },
			{ href: "/broken", section: "Missing title" },
		])
		expect(parseNotFoundCandidates(raw)).toEqual([
			{ href: "/pricing", title: "Pricing", section: "Maple" },
		])
		expect(parseNotFoundCandidates("{not json")).toEqual([])
	})
})
