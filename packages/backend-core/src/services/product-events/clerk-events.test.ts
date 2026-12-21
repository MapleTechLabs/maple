import { expect, it } from "vitest"
import {
	type ClerkOrganizationMembershipData,
	membershipProductEvent,
	signupCompletedEvent,
} from "./clerk-events"
import { Option } from "effect"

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

it("signupCompletedEvent", () => {
	// classes a company address as work, next to its domain
	expect.soft(signup("Jane@Acme.IO").attributes).toEqual({
		sign_up_source: "email",
		email_domain: "acme.io",
		email_class: "work",
	})

	// classes a free-mail address as personal
	expect.soft(signup("jane@GMAIL.com").attributes).toEqual({
		sign_up_source: "email",
		email_domain: "gmail.com",
		email_class: "personal",
	})

	// leaves the domain and the class off a signup with no address
	const event = signupCompletedEvent({ id: "user_1" }, TIMESTAMP)
	expect.soft(event.attributes).toEqual({ sign_up_source: "email" })

	// never carries the address itself
	expect.soft(JSON.stringify(signup("jane@acme.io"))).not.toContain("jane")
})

const membership = (member: {
	readonly userId: string
	readonly identifier?: string | null
	readonly createdBy?: string | null
}): ClerkOrganizationMembershipData => ({
	organization: {
		id: "org_1",
		...Option.match(Option.fromUndefinedOr(member.createdBy), {
			onNone: () => undefined,
			onSome: (createdBy) => ({ created_by: createdBy }),
		}),
	},
	public_user_data: {
		user_id: member.userId,
		...Option.match(Option.fromUndefinedOr(member.identifier), {
			onNone: () => undefined,
			onSome: (identifier) => ({ identifier }),
		}),
	},
	role: "org:member",
})

const joined = (member: Parameters<typeof membership>[0]) =>
	membershipProductEvent("organizationMembership.created", membership(member), TIMESTAMP)

it("membershipProductEvent", () => {
	// writes the org's signup_email_class once, from its creator's mailbox
	expect.soft(joined({ userId: "user_1", createdBy: "user_1", identifier: "sam@Gmail.com" })).toEqual({
		name: "member_joined",
		userId: "user_1",
		groupId: "org_1",
		timestamp: TIMESTAMP,
		attributes: { role: "org:member" },
		groupSetOnce: { signup_email_class: "personal" },
	})
	expect
		.soft(joined({ userId: "user_1", createdBy: "user_1", identifier: "sam@acme.io" })?.groupSetOnce)
		.toEqual({ signup_email_class: "work" })

	// leaves the class alone when a later member joins from another kind of mailbox
	const later = joined({ userId: "user_2", createdBy: "user_1", identifier: "lee@acme.io" })
	expect.soft(later).toEqual({
		name: "member_joined",
		userId: "user_2",
		groupId: "org_1",
		timestamp: TIMESTAMP,
		attributes: { role: "org:member" },
	})

	// writes nothing when the payload does not name the creator
	expect.soft(joined({ userId: "user_1", identifier: "sam@acme.io" })?.groupSetOnce).toBeUndefined()
	expect
		.soft(joined({ userId: "user_1", createdBy: null, identifier: "sam@acme.io" })?.groupSetOnce)
		.toBeUndefined()

	// writes nothing for a creator whose identifier is not an address
	expect.soft(joined({ userId: "user_1", createdBy: "user_1" })?.groupSetOnce).toBeUndefined()
	expect
		.soft(joined({ userId: "user_1", createdBy: "user_1", identifier: "+15551234567" })?.groupSetOnce)
		.toBeUndefined()

	// does not rewrite the class when the creator is removed
	const removed = membershipProductEvent(
		"organizationMembership.deleted",
		membership({ userId: "user_1", createdBy: "user_1", identifier: "sam@gmail.com" }),
		TIMESTAMP,
	)
	expect.soft(removed?.name).toBe("member_removed")
	expect.soft(removed?.groupSetOnce).toBeUndefined()

	// never carries the address itself
	const event = joined({ userId: "user_1", createdBy: "user_1", identifier: "sam@gmail.com" })
	expect.soft(JSON.stringify(event)).not.toContain("sam")
})
