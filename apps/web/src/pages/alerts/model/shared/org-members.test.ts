import { OrgMemberResponse, OrgMembersResponse, UserId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Schema } from "effect"
import { expect, it } from "vitest"
import { memberName, membersOf } from "./org-members"

const userId = Schema.decodeSync(UserId)

const member = (
	id: string,
	fields: Partial<Pick<OrgMemberResponse, "name" | "imageUrl" | "permissions">> = {},
) =>
	new OrgMemberResponse({
		userId: userId(id),
		name: fields.name ?? null,
		identifier: `${id}@acme.test`,
		imageUrl: fields.imageUrl ?? null,
		permissions: fields.permissions ?? Policy.grantsOf(["org:member"]),
	})

it("org members", () => {
	{
		// names members by name, else by email, and keeps only uploaded images
		const members = membersOf(
			new OrgMembersResponse({
				members: [
					member("user_ada", { name: "Ada Lovelace", imageUrl: "https://img.test/ada" }),
					member("user_ben"),
				],
			}),
		)
		expect.soft(members).toEqual([
			{
				userId: "user_ada",
				name: "Ada Lovelace",
				email: "user_ada@acme.test",
				imageUrl: "https://img.test/ada",
				canRespondToIncidents: true,
			},
			{
				userId: "user_ben",
				name: "user_ben@acme.test",
				email: "user_ben@acme.test",
				imageUrl: "",
				canRespondToIncidents: true,
			},
		])
		expect.soft(memberName(members, "user_ada")).toBe("Ada Lovelace")
	}
	{
		// says who can respond to incidents from what each member's role grants
		const members = membersOf(
			new OrgMembersResponse({
				members: [
					member("user_eng", { permissions: Policy.grantsOf(["org:engineer"]) }),
					member("user_ana", { permissions: Policy.grantsOf(["org:analyst"]) }),
					member("user_cus", { permissions: ["telemetry:read", "incidents:respond"] }),
				],
			}),
		)
		expect.soft(Arr.map(members, (entry) => entry.canRespondToIncidents)).toEqual([true, false, true])
	}

	// reads unknown ids as former members only once the whole directory is known
	expect.soft(memberName(null, "user_1")).toBe("Member")
	expect.soft(memberName([], "user_1")).toBe("A former member")
})
