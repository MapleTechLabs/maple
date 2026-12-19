import { expect, it } from "vitest"
import { Option, Schema } from "effect"
import {
	GithubAuditCategoryChanges,
	githubAuditCategoryEnabled,
	githubAuditCategoryStates,
} from "./github-audit"

it("github audit categories", () => {
	// uses the org's choice where it made one, and the default elsewhere
	const overrides = { forcePushes: false, releases: true, retiredCategory: true }
	expect.soft(githubAuditCategoryEnabled(overrides, "forcePushes")).toBe(false)
	expect.soft(githubAuditCategoryEnabled(overrides, "releases")).toBe(true)
	expect.soft(githubAuditCategoryEnabled(overrides, "members")).toBe(true)
	expect.soft(githubAuditCategoryEnabled(overrides, "refCreations")).toBe(false)
	const states = githubAuditCategoryStates({})
	expect.soft(states.refDeletions).toBe(true)
	expect.soft(states.securityAlerts).toBe(false)

	// reads a partial change, keeping only categories it knows
	const decode = Schema.decodeUnknownOption(GithubAuditCategoryChanges)
	expect.soft(decode({ forks: true })).toEqual(Option.some({ forks: true }))
	expect.soft(decode({ forks: true, notACategory: true })).toEqual(Option.some({ forks: true }))
	expect.soft(Option.isNone(decode({ forks: "yes" }))).toBe(true)
})
