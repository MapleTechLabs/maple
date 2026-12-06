import { describe, expect, it } from "vitest"
import {
	type ClerkOrganizationMembershipData,
	membershipProductEvent,
	signupCompletedEvent,
} from "./clerk-events"

const TIMESTAMP = 1_700_000_000_000

const signup = (email: string | undefined) =>
	signupCompletedEvent(
		{
			id: "user_1",
			primary_email_address_id: "idn_2",
			email_addresses: [
				{ id: "idn_1", email_address: "old@gmail.com" },
				...(email === undefined ? [] : [{ id: "idn_2", email_address: email }]),
			],
		},
		TIMESTAMP,
	)

describe("signupCompletedEvent", () => {
	it("classes a company address as work, next to its domain", () => {
		expect(signup("Jane@Acme.IO").attributes).toEqual({
			sign_up_source: "email",
			email_domain: "acme.io",
			email_class: "work",
		})
	})

	it("classes a free-mail address as personal", () => {
		expect(signup("jane@GMAIL.com").attributes).toEqual({
			sign_up_source: "email",
			email_domain: "gmail.com",
			email_class: "personal",
		})
	})

	it("leaves the domain and the class off a signup with no address", () => {
		const event = signupCompletedEvent({ id: "user_1" }, TIMESTAMP)
		expect(event.attributes).toEqual({ sign_up_source: "email" })
	})

	it("never carries the address itself", () => {
		expect(JSON.stringify(signup("jane@acme.io"))).not.toContain("jane")
	})
})

const membership = (member: {
	readonly userId: string
	readonly identifier?: string | null
	readonly createdBy?: string | null
}): ClerkOrganizationMembershipData => ({
	organization: {
		id: "org_1",
		...(member.createdBy === undefined ? undefined : { created_by: member.createdBy }),
	},
	public_user_data: {
		user_id: member.userId,
		...(member.identifier === undefined ? undefined : { identifier: member.identifier }),
	},
	role: "org:member",
})

const joined = (member: Parameters<typeof membership>[0]) =>
	membershipProductEvent("organizationMembership.created", membership(member), TIMESTAMP)

describe("membershipProductEvent", () => {
	it("writes the org's signup_email_class once, from its creator's mailbox", () => {
		expect(joined({ userId: "user_1", createdBy: "user_1", identifier: "sam@Gmail.com" })).toEqual({
			name: "member_joined",
			userId: "user_1",
			groupId: "org_1",
			timestamp: TIMESTAMP,
			attributes: { role: "org:member" },
			groupSetOnce: { signup_email_class: "personal" },
		})
		expect(
			joined({ userId: "user_1", createdBy: "user_1", identifier: "sam@acme.io" })?.groupSetOnce,
		).toEqual({ signup_email_class: "work" })
	})

	it("leaves the class alone when a later member joins from another kind of mailbox", () => {
		const later = joined({ userId: "user_2", createdBy: "user_1", identifier: "lee@acme.io" })
		expect(later).toEqual({
			name: "member_joined",
			userId: "user_2",
			groupId: "org_1",
			timestamp: TIMESTAMP,
			attributes: { role: "org:member" },
		})
	})

	it("writes nothing when the payload does not name the creator", () => {
		expect(joined({ userId: "user_1", identifier: "sam@acme.io" })?.groupSetOnce).toBeUndefined()
		expect(
			joined({ userId: "user_1", createdBy: null, identifier: "sam@acme.io" })?.groupSetOnce,
		).toBeUndefined()
	})

	it("writes nothing for a creator whose identifier is not an address", () => {
		expect(joined({ userId: "user_1", createdBy: "user_1" })?.groupSetOnce).toBeUndefined()
		expect(
			joined({ userId: "user_1", createdBy: "user_1", identifier: "+15551234567" })?.groupSetOnce,
		).toBeUndefined()
	})

	it("does not rewrite the class when the creator is removed", () => {
		const removed = membershipProductEvent(
			"organizationMembership.deleted",
			membership({ userId: "user_1", createdBy: "user_1", identifier: "sam@gmail.com" }),
			TIMESTAMP,
		)
		expect(removed?.name).toBe("member_removed")
		expect(removed?.groupSetOnce).toBeUndefined()
	})

	it("never carries the address itself", () => {
		const event = joined({ userId: "user_1", createdBy: "user_1", identifier: "sam@gmail.com" })
		expect(JSON.stringify(event)).not.toContain("sam")
	})
})
