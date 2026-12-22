import { rowsToAlertIncidentDocuments, rowsToAlertRuleDocuments } from "@maple/web-data/collections/alerts"
import { assert, describe, it } from "vitest"
import { incidentRow, ruleRow } from "../../../kit/alert-test-rows"
import { evidenceSearch } from "./rail"

const searchOf = (incident: Parameters<typeof incidentRow>[0], rule: Parameters<typeof ruleRow>[1] = {}) => {
	const document = rowsToAlertIncidentDocuments([incidentRow(incident)])[0]
	const ruleDocument = rowsToAlertRuleDocuments([ruleRow(1, rule)], new Map())[0]
	assert.isDefined(document)
	assert.isDefined(ruleDocument)
	return evidenceSearch(ruleDocument, document)
}
const scope = { service_names_json: ["checkout"], environments_json: ["production"] }

describe("an incident's trace link", () => {
	it("lists spans, since a paging service may never own a trace's root", () => {
		const search = searchOf({ signal_type: "error_rate" }, scope)
		assert.deepInclude(search, {
			services: ["checkout"],
			deploymentEnvs: ["production"],
			rootOnly: false,
			hasError: true,
		})
		assert.notProperty(search, "minDurationMs")
	})

	it("opens a latency incident on the spans over its threshold, slowest first", () => {
		assert.deepInclude(
			searchOf({ signal_type: "p95_latency", comparator: "gt", threshold: 800 }, scope),
			{
				minDurationMs: 800,
				sortBy: "durationMs",
				sortDir: "desc",
			},
		)
		// A rule that fires when latency drops has no slow span to look for.
		assert.notProperty(
			searchOf({ signal_type: "p95_latency", comparator: "lt", threshold: 800 }, scope),
			"minDurationMs",
		)
	})

	it("keeps the root-only list when the rule covers every service", () => {
		const search = searchOf(
			{ signal_type: "error_rate", group_key: "" },
			{ service_names_json: [], environments_json: [] },
		)
		assert.notProperty(search, "rootOnly")
		assert.notProperty(search, "services")
		assert.notProperty(search, "deploymentEnvs")
	})
})
