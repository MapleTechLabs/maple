import { describe, expect, it } from "vitest"
import { orgRoleLabel, orgRoleNoun, roleChangePrompt, toOrgRole } from "./org-membership"

describe("toOrgRole", () => {
	it("reads unknown Clerk roles as analyst, the least a person can hold", () => {
		expect(toOrgRole("org:admin")).toBe("org:admin")
		expect(toOrgRole("org:billing")).toBe("org:analyst")
		expect(orgRoleLabel("org:viewer")).toBe("Analyst")
	})

	it("shows root, which has no entry of its own, as a member", () => {
		expect(orgRoleLabel("root")).toBe("Member")
	})

	it("names the analyst role in a role change prompt", () => {
		const prompt = roleChangePrompt("Ada", "org:analyst")
		expect(prompt.confirmLabel).toBe("Make analyst")
		expect(prompt.question).toContain("Make Ada an analyst?")
		expect(prompt.question).toContain("Read access only")
	})
})

describe("engineer role", () => {
	it("keeps org:engineer as its own role with its own label", () => {
		expect(toOrgRole("org:engineer")).toBe("org:engineer")
		expect(orgRoleLabel("org:engineer")).toBe("Engineer")
		expect(orgRoleNoun("org:engineer")).toBe("an engineer")
		expect(orgRoleNoun("org:member")).toBe("a member")
	})

	it("asks before a role change, naming the person and the new role", () => {
		const prompt = roleChangePrompt("Ada", "org:engineer")
		expect(prompt.confirmLabel).toBe("Make engineer")
		expect(prompt.question).toMatch(/^Make Ada an engineer\? /)
		expect(roleChangePrompt("Ada", "org:admin").confirmLabel).toBe("Make admin")
	})
})
