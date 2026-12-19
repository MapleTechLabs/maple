import { expect, it } from "vitest"
import { orgRoleLabel, orgRoleNoun, roleChangePrompt, toOrgRole } from "./org-membership"

it("toOrgRole", () => {
	// reads unknown Clerk roles as analyst, the least a person can hold
	expect.soft(toOrgRole("org:admin")).toBe("org:admin")
	expect.soft(toOrgRole("org:billing")).toBe("org:analyst")
	expect.soft(orgRoleLabel("org:viewer")).toBe("Analyst")

	// shows root, which has no entry of its own, as a member
	expect.soft(orgRoleLabel("root")).toBe("Member")

	// names the analyst role in a role change prompt
	const prompt = roleChangePrompt("Ada", "org:analyst")
	expect.soft(prompt.confirmLabel).toBe("Make analyst")
	expect.soft(prompt.question).toContain("Make Ada an analyst?")
	expect.soft(prompt.question).toContain("Read access only")
})

it("engineer role", () => {
	// keeps org:engineer as its own role with its own label
	expect.soft(toOrgRole("org:engineer")).toBe("org:engineer")
	expect.soft(orgRoleLabel("org:engineer")).toBe("Engineer")
	expect.soft(orgRoleNoun("org:engineer")).toBe("an engineer")
	expect.soft(orgRoleNoun("org:member")).toBe("a member")

	// asks before a role change, naming the person and the new role
	const prompt = roleChangePrompt("Ada", "org:engineer")
	expect.soft(prompt.confirmLabel).toBe("Make engineer")
	expect.soft(prompt.question).toMatch(/^Make Ada an engineer\? /)
	expect.soft(roleChangePrompt("Ada", "org:admin").confirmLabel).toBe("Make admin")
})
