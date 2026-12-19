import { expect, it } from "vitest"
import { awsGrantsMatch, awsModuleGranted } from "./aws"

it("awsModuleGranted", () => {
	// counts the audit log as granted by the Security scan policy
	expect.soft(awsModuleGranted(["cost", "security"], "audit")).toBe(true)

	// needs the module's own policy otherwise
	expect.soft(awsModuleGranted(["cost"], "audit")).toBe(false)
	expect.soft(awsModuleGranted(["audit"], "security")).toBe(false)
	expect.soft(awsModuleGranted(null, "cost")).toBe(false)
})

it("awsGrantsMatch", () => {
	// matches a Security scan role asked for the audit log too, with no stack update
	expect.soft(awsGrantsMatch(["security"], ["security"])).toBe(true)
	expect.soft(awsGrantsMatch(["security", "audit"], ["security"])).toBe(true)

	// flags a module asked for and not granted, and a policy left attached
	expect.soft(awsGrantsMatch(["cost", "audit"], ["cost"])).toBe(false)
	expect.soft(awsGrantsMatch(["cost"], ["cost", "security"])).toBe(false)
})
