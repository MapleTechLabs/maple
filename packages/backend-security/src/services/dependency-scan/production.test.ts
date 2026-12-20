import { expect, it } from "vitest"
import { riskScore } from "./production"
import { Array as Arr } from "effect"

const rank = (
	findings: ReadonlyArray<{
		readonly name: string
		readonly severity: "critical" | "high" | "medium" | "low" | "unknown"
		readonly relation: "direct" | "dev" | "transitive" | "unknown"
		readonly spans: number
	}>,
) =>
	Arr.map(
		[...findings].sort((a, b) => riskScore(b, b.spans) - riskScore(a, a.spans)),
		(finding) => finding.name,
	)

it("riskScore", () => {
	// puts a medium advisory a busy service runs above a high one nothing deploys
	expect
		.soft(
			rank([
				{ name: "high, not deployed", severity: "high", relation: "direct", spans: 0 },
				{ name: "medium, in production", severity: "medium", relation: "transitive", spans: 50_000 },
			]),
		)
		.toEqual(["medium, in production", "high, not deployed"])

	// ranks the same advisory by the traffic that runs it
	expect
		.soft(
			rank([
				{ name: "quiet", severity: "high", relation: "transitive", spans: 10 },
				{ name: "busy", severity: "high", relation: "transitive", spans: 1_000_000 },
				{ name: "undeployed", severity: "high", relation: "transitive", spans: 0 },
			]),
		)
		.toEqual(["busy", "quiet", "undeployed"])

	// keeps a critical advisory first even when it is only a direct dependency nothing deploys
	expect
		.soft(
			rank([
				{ name: "low, busy", severity: "low", relation: "transitive", spans: 1_000_000 },
				{ name: "critical, undeployed", severity: "critical", relation: "direct", spans: 0 },
			]),
		)
		.toEqual(["critical, undeployed", "low, busy"])

	// ranks a dev-only dependency below the same advisory shipped to users
	expect
		.soft(
			rank([
				{ name: "dev", severity: "high", relation: "dev", spans: 0 },
				{ name: "transitive", severity: "high", relation: "transitive", spans: 0 },
			]),
		)
		.toEqual(["transitive", "dev"])
})
