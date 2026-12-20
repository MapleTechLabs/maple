import { assert, describe, it } from "@effect/vitest"
import { Array as Arr, Option } from "effect"
import { type FleetActivity, fleetActivityCategory, fleetActivityToEvent } from "./activities"

const activity = (overrides: Partial<FleetActivity>): FleetActivity => ({
	id: 41,
	created_at: "2026-11-19T10:00:00Z",
	type: "edited_agent_options",
	actor_full_name: "Jane Admin",
	actor_id: 3,
	actor_email: "jane@acme.test",
	fleet_initiated: false,
	details: null,
	...overrides,
})

const SOURCE = { account: "Acme Corp", server: "fleet.example.com" }

const eventOf = (overrides: Partial<FleetActivity>) =>
	Option.getOrThrow(fleetActivityToEvent(activity(overrides), SOURCE))

describe("fleetActivityToEvent", () => {
	it("reads a failed login as a failure by an unproven address, with its IP", () => {
		const event = eventOf({
			type: "user_failed_login",
			actor_id: null,
			actor_full_name: null,
			actor_email: null,
			details: { email: "mallory@evil.test", public_ip: "203.0.113.9" },
		})
		assert.deepStrictEqual(
			[event.category, event.outcome, event.actor, event.originIp],
			["authentication", "failure", { type: "unknown", email: "mallory@evil.test" }, "203.0.113.9"],
		)
	})

	// Shapes as Fleet 4.62, 4.95 and 5.0 servers send them: `team_*`, both, then `fleet_*` alone.
	it("names the fleet a fleet activity is about, as Fleet sends it", () => {
		for (const [_version, type, details] of [
			["4.62", "created_team", { team_id: 4, team_name: "Servers" }],
			[
				"4.95",
				"created_team",
				{ team_id: 4, fleet_id: 4, team_name: "Servers", fleet_name: "Servers" },
			],
			["5.0", "created_fleet", { fleet_id: 4, fleet_name: "Servers" }],
		] as const) {
			const event = eventOf({ type, details })
			assert.deepStrictEqual(
				[event.category, event.target],
				["configuration", { type: "fleet", id: "4", name: "Servers" }],
			)
		}
	})

	it("files a fleet role change under permissions, under Fleet 5's name for it too", () => {
		assert.deepStrictEqual(
			Arr.map(
				["changed_user_team_role", "changed_user_fleet_role", "deleted_user_fleet_role"],
				(type) => fleetActivityCategory(type),
			),
			["permission", "permission", "permission"],
		)
	})
})

describe("fleetActivityCategory", () => {
	it("sorts the types an audit rule is written against", () => {
		assert.deepStrictEqual(
			Arr.map(
				[
					"changed_user_global_role",
					"created_user",
					"edited_enroll_secrets",
					"read_host_disk_encryption_key",
					"created_policy",
					"applied_spec_team",
					"locked_host",
					"installed_software",
					"some_new_activity",
				],
				fleetActivityCategory,
			),
			[
				"permission",
				"membership",
				"credential",
				"data_access",
				"configuration",
				"configuration",
				"resource",
				"resource",
				"other",
			],
		)
	})
})
