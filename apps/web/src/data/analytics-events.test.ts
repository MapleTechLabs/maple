import { OrgId, UserId } from "@maple/domain"
import { Option, Schema } from "effect"
import { describe, expect, test } from "vitest"
import type { ClerkSnapshot } from "../platform/clerk"
import { identityOf, isSameIdentity } from "../platform/session-identity"

const orgId = Schema.decodeSync(OrgId)("org_acme")

const snapshot = (fullName: string | null): ClerkSnapshot => ({
	maybeUserId: Option.some(UserId.make("user_ada")),
	maybeOrgId: Option.some(orgId),
	maybeUser: Option.some({ fullName, email: "ada@acme.test", imageUrl: "" }),
	maybeOrganization: Option.none(),
	memberships: [],
	maybeRole: Option.some("org:admin"),
	maybeGrants: Option.none(),
	maybePendingTask: Option.none(),
})

describe("session identity", () => {
	test("the signed-in user, org, role and plan name the session; signed out is nobody", () => {
		expect(identityOf(snapshot("Ada Lovelace"), "startup")).toEqual({
			id: "user_ada",
			username: "Ada Lovelace",
			email: "ada@acme.test",
			groupId: "org_acme",
			traits: { role: "org:admin", plan: "startup" },
		})
		expect(identityOf({ ...snapshot("Ada"), maybeRole: Option.none() }, null)?.traits).toEqual({})
		expect(identityOf({ ...snapshot(null), maybeUserId: Option.none() }, null)).toBeNull()
	})

	test("identify runs again only when a primitive changed, the plan and role included", () => {
		const ada = identityOf(snapshot("Ada"), null)
		expect(isSameIdentity(ada, identityOf(snapshot("Ada"), null))).toBe(true)
		expect(isSameIdentity(ada, identityOf(snapshot("Ada L."), null))).toBe(false)
		expect(isSameIdentity(ada, identityOf(snapshot("Ada"), "startup"))).toBe(false)
		expect(
			isSameIdentity(
				ada,
				identityOf({ ...snapshot("Ada"), maybeRole: Option.some("org:member") }, null),
			),
		).toBe(false)
	})
})
