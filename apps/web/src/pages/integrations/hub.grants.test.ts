// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { dataSource, LINEAR_CONNECTED } from "./fixture-data"
import { button, givenHub, run, text } from "./hub-scene"
import { ALL_ABSENT } from "./hub-states"

// With a session (Clerk), the "Query in place" cards follow the session's `data_sources:manage`.
const MEMBER = Policy.grantsOf(["org:member"])
const STATUSES = { ...ALL_ABSENT, linear: { ok: LINEAR_CONNECTED }, dataSources: { ok: [dataSource("ok")] } }

describe("integrations hub grants", () => {
	it("a member reads every connection, with no connect cards for data sources only admins can save", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: STATUSES, grants: MEMBER })
					s.expect(text("shop-prod")).toExist()
					s.expect(text("Acme Eng")).toExist()
					s.expect(text("Query in place")).toBeAbsent()
					s.expect(button(/^ClickHouse/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an admin gets the data source cards", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenHub({ statuses: STATUSES, grants: Policy.allPermissions })
					s.expect(text("Query in place")).toExist()
					s.expect(button(/^ClickHouse/)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
