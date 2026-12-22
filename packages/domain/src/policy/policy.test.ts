import { assert, describe, expect, it } from "@effect/vitest"
import { Array as Arr, Effect, Option, Record as Rec, Schema } from "effect"
import * as Policy from "./index"

class Forbidden extends Schema.TaggedError<Forbidden>()("@maple/test/Forbidden", {
	message: Schema.String,
}) {}

const presetOf = (clerkKey: string) => Policy.grantsOf([clerkKey])

it("Policy.grantsOf", () => {
	// lets an engineer change technical setup but not billing, members or roles
	const engineer = presetOf("org:engineer")
	expect.soft(Policy.can(engineer, "integrations:manage")).toBe(true)
	expect.soft(Policy.can(engineer, "oncall:manage")).toBe(true)
	expect.soft(Policy.can(engineer, "billing:manage")).toBe(false)
	expect.soft(Policy.can(engineer, "members:manage")).toBe(false)
	expect.soft(Policy.can(engineer, "roles:manage")).toBe(false)
	expect.soft(Policy.can(engineer, "security:manage")).toBe(true)
	expect.soft(Policy.can(engineer, "security_audit:run")).toBe(false)

	// gives admins and root every permission
	expect.soft(presetOf("org:admin")).toEqual(Policy.allPermissions)
	expect.soft(presetOf("root")).toEqual(Policy.allPermissions)

	// gives an analyst read access and nothing that changes the organization
	expect
		.soft(presetOf("org:analyst"))
		.toEqual([
			"telemetry:read",
			"query:sql",
			"dashboards:edit",
			"dashboards:share",
			"ai:ask",
			"devices:connect",
			"deployments:read",
		])

	// gives a member read access, everyday work and incident response
	const member = presetOf("org:member")
	expect.soft(member).toHaveLength(17)
	expect.soft(Policy.can(member, "telemetry:read")).toBe(true)
	expect.soft(Policy.can(member, "ai:act")).toBe(true)
	expect.soft(Policy.can(member, "incidents:respond")).toBe(true)
	expect.soft(Policy.can(member, "alerts:manage")).toBe(false)

	// reads a tenant with no roles as a member, and a Clerk role it does not know as an analyst
	expect.soft(Policy.grantsOf([])).toEqual(presetOf("org:member"))
	expect.soft(presetOf("org:billing")).toEqual(presetOf("org:analyst"))

	// holds nothing for org:custom without permissions on the membership
	expect.soft(Policy.grantsOf([Policy.CUSTOM_ROLE_CLERK_KEY])).toEqual([])

	// holds the membership's permissions for org:custom, with what they imply
	expect
		.soft(Policy.grantsOf([Policy.CUSTOM_ROLE_CLERK_KEY], ["alerts:manage", "ingest_keys:roll"]))
		.toEqual(["telemetry:read", "alerts:manage", "ingest_keys:view", "ingest_keys:roll"])
	expect
		.soft(Policy.grantsOf([Policy.CUSTOM_ROLE_CLERK_KEY], ["billing:manage"]))
		.toEqual(["billing:manage"])

	// holds what any of several roles holds
	expect.soft(Policy.can(Policy.grantsOf(["org:member", "org:admin"]), "billing:manage")).toBe(true)

	// holds what each built-in role's permissions imply
	for (const entry of Policy.builtInRoles) {
		expect.soft(Policy.withImplied(entry.permissions)).toEqual(presetOf(entry.clerkKey))
	}

	// nests the built-in roles: each holds everything the one below it holds
	const presets = Arr.map(Policy.builtInRoles, (entry) => presetOf(entry.clerkKey))
	for (const [lower, upper] of Arr.zip(presets.slice(0, -1), presets.slice(1))) {
		expect.soft(Policy.exceeds(lower, upper)).toBe(false)
		expect.soft(Policy.exceeds(upper, lower)).toBe(true)
	}
})

describe("Policy.check", () => {
	it.effect("passes when the grants hold the permission", () =>
		Effect.gen(function* () {
			yield* Policy.check(
				presetOf("org:engineer"),
				"alerts:manage",
				(denial) => new Forbidden({ message: denial.message }),
			)

			{
				// fails with the caller's error and a message naming the built-in roles that have it
				const error = yield* Effect.flip(
					Policy.check(
						presetOf("org:member"),
						"integrations:manage",
						(denial) => new Forbidden({ message: denial.message }),
					),
				)
				assert.instanceOf(error, Forbidden)
				expect(error.message).toBe(
					"This needs the Manage integrations permission. Admin and Engineer have it. Ask an admin for access.",
				)
			}
			{
				// says every built-in role has a read permission
				const error = yield* Effect.flip(
					Policy.check(
						[],
						"telemetry:read",
						(denial) => new Forbidden({ message: denial.message }),
					),
				)
				expect(error.message).toBe(
					"This needs the Read telemetry permission. Every built-in role has it, so ask an admin about yours.",
				)
			}
		}),
	)

	it("names a single holder in the singular", () => {
		expect(Policy.denialFor("billing:manage").message).toBe(
			"This needs the Manage billing permission. Admin has it. Ask an admin for access.",
		)
	})
})

describe("Policy.exceeds", () => {
	it("is true only when the pinned grants hold something the current ones lack", () => {
		expect(Policy.exceeds(["alerts:manage"], ["alerts:manage", "billing:manage"])).toBe(false)
		expect(Policy.exceeds(["alerts:manage", "billing:manage"], ["alerts:manage"])).toBe(true)
		expect(Policy.exceeds([], [])).toBe(false)
	})
})

it("permission codes", () => {
	// gives every permission its own code
	const codes = Arr.map(Rec.values(Policy.permissions), (spec) => spec.code)
	expect.soft(Arr.dedupe(codes)).toHaveLength(codes.length)

	// round-trips a custom role's permissions through their codes
	const list: Policy.Grants = ["telemetry:read", "alerts:manage", "oncall:manage"]
	expect
		.soft(Policy.decodeCustomPermissions(Policy.encodePermissions(list)))
		.toEqual(Policy.decodeCustomPermissions(Policy.encodePermissions(Arr.reverse(list))))
	expect
		.soft(new Set(Policy.decodeCustomPermissions(Policy.encodePermissions(list))))
		.toEqual(new Set(list))

	// keeps every way to reach Admin's power out of custom roles
	for (const permission of [
		"members:manage",
		"roles:manage",
		"organization:manage",
		"api_keys:manage",
		"sso:manage",
		"warehouse:manage",
		"code_review:auto_approve",
	] as const) {
		expect.soft(Policy.grantableToCustomRoles(permission)).toBe(false)
	}
	expect.soft(Policy.grantableToCustomRoles("billing:manage")).toBe(true)

	// drops codes it does not know and permissions a custom role may not hold
	const stored = [...Policy.encodePermissions(["members:manage", "roles:manage", "billing:manage"]), 9999]
	expect.soft(Policy.decodeCustomPermissions(stored)).toEqual(["billing:manage"])

	// adds what stored permissions imply, so a role stored before an implication gains it
	expect
		.soft(Policy.decodeCustomPermissions(Policy.encodePermissions(["query:sql"])))
		.toEqual(["telemetry:read", "query:sql"])

	// stores a permission named twice once
	expect
		.soft(Policy.encodePermissions(["query:sql", "alerts:manage", "query:sql"]))
		.toEqual(Policy.encodePermissions(["query:sql", "alerts:manage"]))
})

describe("custom role metadata", () => {
	const roleId = "role_abcdefabcdef"

	it("reads an org:custom member's permissions from the membership metadata", () => {
		const metadata = {
			[Policy.MEMBERSHIP_ROLE_METADATA_KEY]: {
				id: roleId,
				permissions: Policy.encodePermissions(["alerts:manage"]),
			},
		}
		expect
			.soft(Policy.customPermissionsFromMembershipMetadata(metadata))
			.toEqual(["telemetry:read", "alerts:manage"])

		// grants nothing for missing or malformed membership metadata
		expect.soft(Policy.customPermissionsFromMembershipMetadata(undefined)).toEqual([])
		expect
			.soft(Policy.customPermissionsFromMembershipMetadata({ maple_role: { id: "nope" } }))
			.toEqual([])
		expect.soft(Option.isNone(Policy.membershipRoleFromMetadata({ maple_role: "x" }))).toBe(true)

		// reads the organization's role definitions, and none from unreadable metadata
		const stored = {
			[Policy.ORG_ROLES_METADATA_KEY]: {
				roles: [
					{
						id: roleId,
						name: "On-call",
						description: "",
						permissions: [10],
						createdAt: 1,
						updatedAt: 2,
					},
				],
			},
			region: "eu",
		}
		expect
			.soft(Arr.map(Policy.customRolesFromOrgMetadata(stored), (role) => role.name))
			.toEqual(["On-call"])
		expect.soft(Policy.customRolesFromOrgMetadata({ maple_roles: { roles: [{ id: 1 }] } })).toEqual([])

		// starts an organization without definitions at version 0, and refuses to read garbled ones
		expect
			.soft(Policy.versionedCustomRolesFromOrgMetadata({ region: "eu" }))
			.toEqual(Option.some({ version: 0, roles: [] }))
		// A writer that read this as no roles would replace every role the organization has.
		expect
			.soft(
				Option.isNone(
					Policy.versionedCustomRolesFromOrgMetadata({ maple_roles: { roles: [{ id: 1 }] } }),
				),
			)
			.toBe(true)
	})
})

describe("namespace-limited roles", () => {
	const scopedGrants = Policy.grantsOf(
		[Policy.CUSTOM_ROLE_CLERK_KEY],
		Policy.decodeCustomPermissions(Policy.encodePermissions([Policy.SCOPED_READ, "support:join"])),
	)

	it("holds the scoped read without Read telemetry, so a telemetry:read check refuses it", () => {
		expect.soft(scopedGrants).toEqual([Policy.SCOPED_READ, "support:join"])
		expect.soft(Policy.can(scopedGrants, "telemetry:read")).toBe(false)
		expect.soft(Policy.isScoped(scopedGrants)).toBe(true)

		// is not limited when it also holds Read telemetry, or holds neither read
		expect.soft(Policy.isScoped(["telemetry:read", Policy.SCOPED_READ])).toBe(false)
		expect.soft(Policy.isScoped(["telemetry:read"])).toBe(false)
		expect.soft(Policy.isScoped(["billing:manage"])).toBe(false)

		// Only the roles API keeps the two apart when a role is saved; stored codes are not trusted to.
		// stays limited when its stored codes also name a permission that needs all telemetry
		const codes = Policy.encodePermissions([
			Policy.SCOPED_READ,
			"telemetry:read",
			"alerts:manage",
			"support:join",
		])
		expect.soft(Policy.decodeCustomPermissions(codes)).toEqual([Policy.SCOPED_READ, "support:join"])

		// is never reached through another permission
		for (const permission of Policy.allPermissions) {
			if (permission === Policy.SCOPED_READ) continue
			expect.soft(Policy.withImplied([permission])).not.toContain(Policy.SCOPED_READ)
		}
		expect.soft(Policy.withImplied([Policy.SCOPED_READ])).toEqual([Policy.SCOPED_READ])

		// keeps the built-in roles below Admin off the scoped read
		for (const role of ["org:analyst", "org:member", "org:engineer"]) {
			expect.soft(Policy.can(presetOf(role), Policy.SCOPED_READ)).toBe(false)
		}

		// lets a limited role hold only what reads no telemetry
		expect.soft(Policy.holdableWhenScoped("support:join")).toBe(true)
		expect.soft(Policy.holdableWhenScoped("devices:connect")).toBe(true)
		// Billing reads the org's usage from the warehouse, whole.
		expect.soft(Policy.holdableWhenScoped("billing:manage")).toBe(false)
		expect.soft(Policy.holdableWhenScoped("telemetry:read")).toBe(false)
		expect.soft(Policy.holdableWhenScoped("query:sql")).toBe(false)
		expect.soft(Policy.holdableWhenScoped("ingest_keys:roll")).toBe(false)
		expect.soft(Policy.holdableWhenScoped(Policy.SCOPED_READ)).toBe(false)
	})

	it("reads everything with Read telemetry, whatever namespaces travel along", () => {
		expect
			.soft(Policy.dataScopeOf({ permissions: presetOf("org:admin"), namespaces: ["checkout"] }))
			.toEqual(Policy.ALL_DATA)

		// reads its namespaces with the scoped read, and none when they did not travel with it
		expect
			.soft(Policy.dataScopeOf({ permissions: scopedGrants, namespaces: ["payments", "checkout"] }))
			.toEqual({
				_tag: "Namespaces",
				namespaces: ["checkout", "payments"],
			})
		expect.soft(Policy.dataScopeOf({ permissions: scopedGrants })).toEqual({
			_tag: "Namespaces",
			namespaces: [],
		})

		// does not limit a caller that holds neither: the endpoint decides what it may call
		expect
			.soft(Policy.dataScopeOf({ permissions: ["billing:manage"], namespaces: ["checkout"] }))
			.toEqual(Policy.ALL_DATA)

		// narrows two scopes to the namespaces both name
		const a: Policy.DataScope = { _tag: "Namespaces", namespaces: ["checkout", "payments"] }
		const b: Policy.DataScope = { _tag: "Namespaces", namespaces: ["payments", "search"] }
		expect.soft(Policy.narrowDataScope(a, b)).toEqual({ _tag: "Namespaces", namespaces: ["payments"] })
		expect.soft(Policy.narrowDataScope(Policy.ALL_DATA, a)).toEqual(a)
		expect.soft(Policy.narrowDataScope(a, Policy.ALL_DATA)).toEqual(a)
		expect.soft(Policy.narrowDataScope(Policy.ALL_DATA, Policy.ALL_DATA)).toEqual(Policy.ALL_DATA)

		// keys two scopes alike only when they read the same namespaces
		const key = (namespaces: ReadonlyArray<string>) =>
			Policy.dataScopeKey({ _tag: "Namespaces", namespaces })
		expect.soft(key(["b", "a"])).toBe(key(["a", "b", "a"]))
		// One namespace whose text reads like two is not the two.
		expect.soft(key(["a,b"])).not.toBe(key(["a", "b"]))
		expect.soft(key([])).not.toBe(Policy.dataScopeKey(Policy.ALL_DATA))

		// reads a membership's namespaces beside its permissions
		const metadata = {
			[Policy.MEMBERSHIP_ROLE_METADATA_KEY]: {
				id: "role_abcdefabcdef",
				permissions: Policy.encodePermissions([Policy.SCOPED_READ]),
				namespaces: ["checkout"],
			},
		}
		expect.soft(Policy.customPermissionsFromMembershipMetadata(metadata)).toEqual([Policy.SCOPED_READ])
		expect.soft(Policy.namespacesFromMembershipMetadata(metadata)).toEqual(["checkout"])
		expect.soft(Policy.namespacesFromMembershipMetadata({})).toEqual([])
	})

	it("grants nothing when a membership's namespaces do not decode", () => {
		const metadata = {
			[Policy.MEMBERSHIP_ROLE_METADATA_KEY]: {
				id: "role_abcdefabcdef",
				permissions: Policy.encodePermissions(["telemetry:read"]),
				namespaces: "checkout",
			},
		}
		expect.soft(Policy.customPermissionsFromMembershipMetadata(metadata)).toEqual([])
		expect.soft(Policy.namespacesFromMembershipMetadata(metadata)).toEqual([])

		// refuses more namespaces than a role may name
		const tooMany = Arr.makeBy(Policy.MAX_ROLE_NAMESPACES + 1, (index) => `ns-${index}`)
		expect.soft(Schema.is(Policy.RoleNamespaces)(tooMany)).toBe(false)
		expect.soft(Schema.is(Policy.RoleNamespaces)(tooMany.slice(1))).toBe(true)
		expect.soft(Schema.is(Policy.RoleNamespaces)([" padded "])).toBe(false)

		// refuses a namespace that could not be written into a warehouse filter
		for (const hostile of ["it's", "back\\slash", "semi;colon", "paren)", "new\nline", "a,b"]) {
			expect.soft(Policy.isScopeValue(hostile)).toBe(false)
			expect.soft(Schema.is(Policy.RoleNamespace)(hostile)).toBe(false)
		}
		for (const fine of ["checkout", "team/payments", "eu-west.prod_2", "søk", "a b", "x:y@z+1"]) {
			expect.soft(Schema.is(Policy.RoleNamespace)(fine)).toBe(true)
		}
	})
})
