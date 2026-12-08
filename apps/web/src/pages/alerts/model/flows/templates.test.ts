import { rowToAlertRuleDocument } from "@maple/web-data/collections/alerts"
import { Array as Arr, Option } from "effect"
import { describe, expect, test } from "vitest"
import { ruleRow } from "../../../../kit/alert-test-rows"
import { graphFromRule } from "./templates"

const SLACK = "0199a001-0000-7000-8000-000000000001"
const ONCALL = "0199a001-0000-7000-8000-000000000002"
const CHAIN = "0199a004-0000-7000-8000-000000000001"

const tiered = Option.getOrThrow(
	rowToAlertRuleDocument(
		ruleRow(1, {
			thresholds_json: [
				{ severity: "warning", value: 5, upper: null, recoveryValue: null, destinationIds: [SLACK] },
				{
					severity: "critical",
					value: 15,
					upper: null,
					recoveryValue: null,
					destinationIds: [ONCALL],
					escalationChainId: CHAIN,
				},
			],
		}),
		new Map(),
	),
)

describe("seeding a flow from a rule", () => {
	test("a two-tier rule branches on the severity a breach opened at", () => {
		const graph = graphFromRule(tiered)
		const edges = Arr.map(graph.edges, (edge) => `${edge.from}->${edge.to}`)
		expect(edges).toEqual([
			"trigger->by_severity",
			"by_severity.critical->notify_critical",
			"by_severity.critical->page_critical",
			"by_severity.otherwise->notify_warning",
		])
		// A critical breach tells both tiers' people, as the rule does; a warning one never pages.
		const critical = Arr.findFirst(graph.nodes, (node) => node.id === "notify_critical")
		expect(Option.map(critical, (node) => (node.kind === "notify" ? node.destination_ids : []))).toEqual(
			Option.some([SLACK, ONCALL]),
		)
	})
})
