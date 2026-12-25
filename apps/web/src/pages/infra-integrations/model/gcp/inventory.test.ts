import { parseWhereClause } from "@maple/domain/where-clause"
import { expect, it } from "vitest"
import { gcpExplorerWhere } from "./inventory"

const readBack = (where: string | null) => {
	const { clauses, warnings } = parseWhereClause(where ?? "")
	expect(warnings).toEqual([])
	return clauses
}

it.each(["checkout", 'say "hi"', "it's", "C:\\temp\\"])(
	"the explorer filter finds a workload named %s",
	(name) => {
		expect(readBack(gcpExplorerWhere("cloudRun", [name]))).toMatchObject([
			{ key: "service.name", operator: "=", value: name },
		])
		expect(readBack(gcpExplorerWhere("pubsub", [name]))).toMatchObject([
			{ key: "resource.gcp.resource.labels.subscription_id", operator: "=", value: name },
		])
	},
)

it.each(['it\'s "on"', 'x" AND service.name = "y\' z'])("a workload named %s has no filter", (name) => {
	expect(gcpExplorerWhere("cloudRun", [name])).toBeNull()
	expect(gcpExplorerWhere("pubsub", [name])).toBeNull()
})
