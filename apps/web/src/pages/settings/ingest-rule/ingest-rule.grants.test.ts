// Every `ingest_rules:manage` check the Foldkit ingest rule editor made, on the native page: who
// sees the form, who may save it, and the read-only state before the session answers.
import * as Policy from "@maple/domain/policy"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { DROP_DEBUG } from "./fixture-rules"
import { IngestRuleMessage as Msg } from "./model"
import { button, given, run, story, text, textbox } from "./scene"

const DENIAL = "Your role can't change this"
const TEMPLATE = { search: { template: "drop-debug-logs" } }
const SAVED = { ruleId: DROP_DEBUG.id, rule: DROP_DEBUG }

/** A custom role that holds this permission and nothing else of an admin's. */
const RULE_KEEPER: ReadonlyArray<Policy.Permission> = [
	...Policy.grantsOf(["org:member"]),
	"ingest_rules:manage",
]

const MANAGERS = [
	["an admin", Policy.grantsOf(["org:admin"])],
	["an engineer", Policy.grantsOf(["org:engineer"])],
	["a custom role with ingest_rules:manage", RULE_KEEPER],
] as const

const READERS = [
	["a member", Policy.grantsOf(["org:member"])],
	["an analyst", Policy.grantsOf(["org:analyst"])],
] as const

describe("ingest rule editor grants", () => {
	it("gets the form and may create the rule", async () => {
		for (const [_, grants] of MANAGERS) {
			expect(Policy.can(grants, "ingest_rules:manage"), String(_)).toBe(true)
			await expect(
				run(
					Effect.gen(function* () {
						const v = yield* given({ ...TEMPLATE, grants })
						v.expect(textbox("Name")).toExist()
						v.expect(button("Create rule")).toHaveAttribute("disabled", false)
						v.expect(text(DENIAL)).toBeAbsent()
					}),
				),
				String(_),
			).resolves.toBeUndefined()
		}
	})

	it("sees who may change rules instead of the form, new or saved", async () => {
		for (const [_, grants] of READERS) {
			expect(Policy.can(grants, "ingest_rules:manage"), String(_)).toBe(false)
			await expect(
				run(
					Effect.gen(function* () {
						const created = yield* given({ ...TEMPLATE, grants })
						created.expect(text(DENIAL)).toExist()
						created.expect(textbox("Name")).toBeAbsent()
						const saved = yield* given({ ...SAVED, grants })
						saved.expect(text(DENIAL)).toExist()
						saved.expect(button("Save changes")).toBeAbsent()
					}),
				),
				String(_),
			).resolves.toBeUndefined()
		}
	})

	it("cannot save, even by sending Save", async () => {
		for (const [_, grants] of READERS) {
			await expect(
				run(
					Effect.gen(function* () {
						const s = yield* story({ ...TEMPLATE, grants })
						s.send(Msg.ClickedSave())
						expect(s.model.isSaving, String(_)).toBe(false)
						expect(s.pending, String(_)).toEqual([])
					}),
				),
				String(_),
			).resolves.toBeUndefined()
		}
	})

	// Unknown is not a denial: the form shows, but nothing saves until the session answers.
	it("before the session answers the form shows and Save is disabled", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const v = yield* given({ ...SAVED, grants: "pending" })
					v.expect(textbox("Name")).toExist()
					v.expect(text(DENIAL)).toBeAbsent()
					v.expect(button("Save changes")).toHaveAttribute("disabled", "")
					const s = yield* story({ ...SAVED, grants: "pending" })
					s.send(Msg.ClickedSave())
					expect(s.model.isSaving).toBe(false)
					expect(s.pending).toEqual([])
				}),
			),
		).resolves.toBeUndefined()
	})
})
