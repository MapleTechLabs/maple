// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Array as Arr, Effect, Record as Rec } from "effect"
import { assert, describe, expect, it } from "vitest"
import { ENGINEER, LIST_NOW, READER } from "../list-states"
import { entryModel } from "./def"
import { listFixtureProps } from "./fixtures"
import { ListPageNoDeps } from "./ListPage"
import { ListMessage } from "./messages"
import { BOARDS, entered, run } from "./story-kit"
import { rowMenuEntries } from "./view-toolbar"

// With a session (Clerk), every write on the list follows `dashboards:edit`; reading and Export do not.
const { role } = HtmlLocator
const DENIAL = Policy.denialFor("dashboards:edit").message
const MODEL = {
	...entryModel({}),
	nowMs: LIST_NOW,
	locale: "en-US",
	isPrefsLoaded: true,
	hasLiveAnswered: true,
}

const over = (grants: ReadonlyArray<Policy.Permission>) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(ListPageNoDeps, listFixtureProps("org_grants"))
		s.given(MODEL, { live: { _tag: "Rows", rows: BOARDS }, grants })
		return s
	})

/** The items of the row menu's group, by value: disabled or not. */
const itemsOf = (grants: ReadonlyArray<Policy.Permission>, isReadOnly: boolean) => {
	const group = rowMenuEntries(grants, isReadOnly)[0]
	const entries = group?._tag === "Group" ? group.entries : []
	return Rec.fromEntries(
		Arr.flatMap(entries, (entry) =>
			entry._tag === "Item" ? [[entry.value, entry.isDisabled === true] as const] : [],
		),
	)
}

describe("dashboards list grants", () => {
	it.each([
		["a reader (telemetry:read only)", READER, false],
		["org:member", Policy.grantsOf(["org:member"]), true],
		["org:engineer", ENGINEER, true],
	] as const)("%s: Create and Import follow dashboards:edit; the rows stay links", (_, grants, canEdit) =>
		expect(
			run(
				Effect.gen(function* () {
					const s = yield* over(grants)
					s.expect(role("link", { name: /Platform overview/ })).toExist()
					s.expect(role("group", { name: DENIAL }))[canEdit ? "toBeAbsent" : "toExist"]()
					if (!canEdit) {
						s.expect(role("button", { name: "Create dashboard" })).toBeDisabled()
						s.expect(role("button", { name: "Import" })).toBeDisabled()
					}
				}),
			),
		).resolves.toBeUndefined(),
	)

	it("the row menu keeps Export for a reader and locks every write", () => {
		expect(itemsOf(READER, false)).toEqual({ export: false, duplicate: true, tags: true, delete: true })
		expect(itemsOf(ENGINEER, false)).toEqual({
			export: false,
			duplicate: false,
			tags: false,
			delete: false,
		})
	})

	it("a read-only list disables the menu's writes and says why", () => {
		expect(itemsOf(ENGINEER, true)).toEqual({ export: false, duplicate: true, tags: true, delete: true })
		const group = rowMenuEntries(ENGINEER, true)[0]
		const labels =
			group?._tag === "Group" ? Arr.filter(group.entries, (entry) => entry._tag === "Label") : []
		expect(labels).toEqual([
			expect.objectContaining({ label: "Dashboard store unreachable, writes are disabled" }),
		])
	})

	it("a reader's picked write starts nothing (the menu is locked, the update checks too)", () =>
		run(
			Effect.gen(function* () {
				const s = yield* entered({ grants: READER })
				s.send(ListMessage.PickedRowAction({ rowId: "dash_platform", value: "delete" })).expectNone()
				assert.isFalse(s.model.isDeleteOpen)
				s.send(
					ListMessage.PickedRowAction({ rowId: "dash_platform", value: "duplicate" }),
				).expectNone()
				s.send(ListMessage.ClickedCreate()).expectNone()
				s.send(ListMessage.ClickedImport()).expectNone()
			}),
		))
})
