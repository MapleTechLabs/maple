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

	// runs the staff-only internal dashboard on US prd alone
	expect
		.soft(Rec.fromEntries(Arr.map(DEPLOYMENTS, (raw) => [raw, profile(raw).deploys.internal])))
		.toEqual({ prd: true, "prd-eu": false, "pr-12": false, "dev-alice": false, "dev-alice-eu": false })

	// forces the collector for one deploy only where the gateway runs
	const pr = parseMapleDeployment("pr-12")
	expect.soft(resolveMapleProfile(pr, { forceCollector: true }).deploys.collector).toBe(true)
	const web = resolveMapleProfile(pr, { webOnlyPreview: true, forceCollector: true })
	expect.soft(web.deploys.collector).toBe(false)
})

describe("deployedDomains", () => {
	it("keeps every hostname of a deployment that runs everything", () => {
		for (const raw of ["prd", "prd-eu", "pr-12"]) {
			const deployment = parseMapleDeployment(raw)
			const domains = resolveMapleDomains(deployment)
			expect(deployedDomains(domains, resolveMapleProfile(deployment))).toEqual(domains)
		}
	})

	it("gives internal.maple.dev to US prd and no other deployment", () => {
		const internalOf = (raw: string) => {
			const deployment = parseMapleDeployment(raw)
			return deployedDomains(resolveMapleDomains(deployment), resolveMapleProfile(deployment)).internal
		}
		expect(Rec.fromEntries(Arr.map(DEPLOYMENTS, (raw) => [raw, internalOf(raw) ?? null]))).toEqual({
			prd: "internal.maple.dev",
			"prd-eu": null,
			"pr-12": null,
			"dev-alice": null,
			"dev-alice-eu": null,
		})
	})
})
