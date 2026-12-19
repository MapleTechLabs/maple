import { describe, expect, it } from "vitest"
import { Option, Schema } from "effect"
import {
	GithubAuditCategoryChanges,
	githubAuditCategoryEnabled,
	githubAuditCategoryStates,
} from "./github-audit"

describe("github audit categories", () => {
	it("uses the org's choice where it made one, and the default elsewhere", () => {
		const overrides = { forcePushes: false, releases: true, retiredCategory: true }
		expect(githubAuditCategoryEnabled(overrides, "forcePushes")).toBe(false)
		expect(githubAuditCategoryEnabled(overrides, "releases")).toBe(true)
		expect(githubAuditCategoryEnabled(overrides, "members")).toBe(true)
		expect(githubAuditCategoryEnabled(overrides, "refCreations")).toBe(false)
		const states = githubAuditCategoryStates({})
		expect(states.refDeletions).toBe(true)
		expect(states.securityAlerts).toBe(false)
	})

	it("reads a partial change, keeping only categories it knows", () => {
		const decode = Schema.decodeUnknownOption(GithubAuditCategoryChanges)
		expect(decode({ forks: true })).toEqual(Option.some({ forks: true }))
		expect(decode({ forks: true, notACategory: true })).toEqual(Option.some({ forks: true }))
		expect(Option.isNone(decode({ forks: "yes" }))).toBe(true)
	})
})
