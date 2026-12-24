import { assert, it } from "@effect/vitest"
import { OrgId, UserId } from "@maple/primitives"
import { Effect, Option, Redacted, Schema } from "effect"
import { vi } from "vitest"
import { makeFindVerifiedMemberEmail } from "./index"

// Clerk's API is faked before any import runs: everyone has a verified address, but only `user_member`
// is in `org_1`. `org_down` answers with an error, `org_gone` does not exist.
vi.hoisted(() => {
	globalThis.fetch = async (input, init) => {
		const request = input instanceof Request ? input : new Request(String(input), init)
		const url = new URL(request.url)
		const [, kind, id] = /^\/v1\/(\w+)\/(\w+)/.exec(url.pathname) ?? []
		if (id === "org_down") return Response.json({ errors: [] }, { status: 503 })
		if (id === "org_gone") return Response.json({ errors: [] }, { status: 404 })
		if (kind === "users") {
			return Response.json({
				object: "user",
				id: "user_member",
				primary_email_address_id: "idn_1",
				email_addresses: [
					{
						object: "email_address",
						id: "idn_1",
						email_address: "ada@acme.test",
						verification: { status: "verified", strategy: "email_code" },
					},
				],
			})
		}
		const isMember = url.searchParams.getAll("user_id").includes("user_member")
		const data = isMember
			? [{ object: "organization_membership", id: "orgmem_1", role: "org:admin", permissions: [] }]
			: []
		return Response.json({ data, total_count: data.length })
	}
})

const org = Schema.decodeSync(OrgId)
const user = Schema.decodeSync(UserId)

it.effect("finds the address of a member only, and fails when Clerk is down", () =>
	Effect.gen(function* () {
		const find = makeFindVerifiedMemberEmail({
			MAPLE_AUTH_MODE: "clerk",
			CLERK_SECRET_KEY: Option.some(Redacted.make("sk_test_member_email")),
		})
		assert.strictEqual(yield* find(user("user_member"), org("org_1")), "ada@acme.test")
		assert.isNull(yield* find(user("user_left"), org("org_1")))
		assert.isNull(yield* find(user("user_member"), org("org_gone")))
		assert.strictEqual((yield* Effect.flip(find(user("user_member"), org("org_down")))).status, 503)
	}),
)
