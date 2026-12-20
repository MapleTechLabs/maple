import { describe, expect, it } from "vitest"
import { parseMapleDeployment, resolveMapleDomains } from "./cloudflare/stage.ts"
import { deployedDomains, resolveMapleProfile } from "./profile.ts"
import { Array as Arr, Record as Rec } from "effect"

const profile = (raw: string) => resolveMapleProfile(parseMapleDeployment(raw))
const DEPLOYMENTS = ["prd", "prd-eu", "pr-12", "dev-alice", "dev-alice-eu"]

it("resolveMapleProfile", () => {
	// Every stage deploys into the same AWS account: one owner per account-region control.
	// puts the AWS security baseline on the prd instances alone, with one account trail
	expect
		.soft(Rec.fromEntries(Arr.map(DEPLOYMENTS, (raw) => [raw, profile(raw).deploys.awsSecurityBaseline])))
		.toEqual({
			prd: "account",
			"prd-eu": "regional",
			"pr-12": "none",
			"dev-alice": "none",
			"dev-alice-eu": "none",
		})

	// forces the collector for one deploy only where the gateway runs
	const pr = parseMapleDeployment("pr-12")
	expect.soft(resolveMapleProfile(pr, { forceCollector: true }).deploys.collector).toBe(true)
	const web = resolveMapleProfile(pr, { webOnlyPreview: true, forceCollector: true })
	expect.soft(web.deploys.collector).toBe(false)

	// both US and EU prd declare their Hyperdrive pools, with US isolating ai and pollers
	const usPrd = profile("prd")
	const euPrd = profile("prd-eu")
	expect.soft(usPrd.database).toBe("declared")
	expect.soft(euPrd.database).toBe("declared")
	expect.soft(usPrd.dbPools).toEqual({ api: 16, ai: 8, alerting: 12, pollers: 8 })
	expect.soft(euPrd.dbPools).toEqual({ api: 8, ai: undefined, alerting: 8, pollers: undefined })
})

describe("deployedDomains", () => {
	it("keeps every hostname of a deployment that runs everything", () => {
		for (const raw of ["prd", "prd-eu", "pr-12"]) {
			const deployment = parseMapleDeployment(raw)
			const domains = resolveMapleDomains(deployment)
			expect(deployedDomains(domains, resolveMapleProfile(deployment))).toEqual(domains)
		}
	})
})
