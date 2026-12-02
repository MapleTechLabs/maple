// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import * as Policy from "@maple/domain/policy"
import { Component } from "@effect/ui"
import { HtmlLocator } from "@effect/ui/html/testing"
import { Menu, MenuEvents } from "@maple/views/kit/Menu"
import type { MenuEntry } from "@maple/views/kit/MenuView"
import { effectUiHtml } from "@maple/views/parity/render"
import { Array as Arr, Effect, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import { chainDestinationUuid } from "../../../../page/alerts/shared/escalation-test-fixtures"
import {
	memberId,
	membersWithAnalysts,
	mixedTargetChain,
	oncallMembers,
	populatedSchedules,
} from "../../../../page/alerts/shared/oncall-test-fixtures"
import { ENTRY_MODEL, menuIdOf } from "./def"
import { emptyForm } from "./form"
import { EscalationChainMessage as Msg, FocusChainElement, SaveChain } from "./messages"
import { button, given, GONE, run, text } from "./scene"
import { addEntries, type ChainView } from "./view-targets"

const REASON = `Can't acknowledge or resolve: their role lacks ${Policy.permissions["incidents:respond"].label}.`

const VIEW: ChainView = {
	model: ENTRY_MODEL,
	form: emptyForm,
	chain: null,
	isEdit: false,
	mayManage: true,
	grants: Policy.grantsOf(["org:engineer"]),
	members: oncallMembers,
	isMembersFailed: false,
	schedules: populatedSchedules(),
	isSchedulesFailed: false,
	destinations: [],
	rules: [],
}

/** The picker's entries for the first step, with the text and HTML each one draws. */
const entriesOf = async (view: Partial<ChainView>) => {
	const entries: Array<MenuEntry<unknown>> = []
	const html = await effectUiHtml((h) => {
		const all = addEntries(
			h,
			{ ...VIEW, ...view },
			emptyForm.steps[0] ?? { key: "s0", targets: [], waitMinutes: "10" },
		)
		entries.push(...all)
		return h.div.children(...Arr.map(all, (entry) => (entry._tag === "Content" ? entry.content : null)))
	})
	const labels = Arr.flatMap(entries, (entry) =>
		entry._tag === "Label"
			? [entry.label]
			: entry._tag === "Group"
				? Arr.map(entry.entries, (item) =>
						item._tag === "Item"
							? `${item.label}${item.meta === undefined ? "" : ` (${item.meta})`}`
							: "",
					)
				: [],
	)
	return { labels, html }
}

describe("escalation chain targets", () => {
	it("people and schedules read by name, with who is on call and who has left", async () => {
		const schedule = populatedSchedules()[0]
		expect(schedule).toBeDefined()
		const chain = mixedTargetChain(chainDestinationUuid(1))
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ existing: chain })
					s.expect(text(schedule?.name ?? "")).toExist()
					s.expect(text(" on call")).toExist()
					s.expect(text(oncallMembers[1]?.name ?? "")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		// Someone removed from the org since the chain was saved.
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						existing: chain,
						members: Arr.filter(oncallMembers, (member) => member.userId !== memberId(0)),
					})
					s.expect(text("Unavailable member")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a person whose role cannot respond is marked on their step, and the chain still saves", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ members: membersWithAnalysts })
					s.type(HtmlLocator.label("Name"), "Data platform")
					const pickPerson = (index: number) =>
						s.childEmit(
							Menu,
							menuIdOf("targets", "s0"),
							MenuEvents.SelectedItem({ value: `user:${memberId(index)}` }),
						)
					// Someone who can respond: the chip alone.
					pickPerson(0)
					s.expect(text("Ben Brook")).toExist()
					s.expect(HtmlLocator.role("img", { name: REASON })).toBeAbsent()
					// Someone who cannot: a mark on the chip and a line that names them and the permission.
					pickPerson(5)
					s.expect(HtmlLocator.role("img", { name: REASON })).toExist()
					s.expect(text(`Mei Chen ${Str.uncapitalize(REASON)}`)).toExist()
					// Paging them is allowed: the save goes out with the person on the step.
					s.click(button("Create chain")).expectExact(SaveChain)
					expect(s.pending[0]?.command.args).toMatchObject({
						payload: {
							steps: [
								{
									targets: [
										{ type: "user", user_id: memberId(0) },
										{ type: "user", user_id: memberId(5) },
									],
								},
							],
						},
					})
					s.resolve(SaveChain, Msg.FailedSaveChain({ failure: GONE }))
					s.click(button("Stop paging Mei Chen on step 1"))
					s.expectExact(FocusChainElement).resolve(FocusChainElement, Component.noop)
					s.expect(HtmlLocator.role("img", { name: REASON })).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("nobody who can respond is warned about, nor anyone before the members load", async () => {
		const everyone = Arr.map(oncallMembers, (member) => ({ ...member, canRespondToIncidents: true }))
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ members: everyone })
					s.childEmit(
						Menu,
						menuIdOf("targets", "s0"),
						MenuEvents.SelectedItem({ value: `user:${memberId(5)}` }),
					)
					s.expect(text("Mei Chen")).toExist()
					s.expect(text("can't acknowledge or resolve")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the person picker says who cannot respond before they are added", async () => {
		const flagged = await entriesOf({ members: membersWithAnalysts })
		expect(flagged.labels).toContain("Omar Haddad (Can't respond)")
		expect(flagged.labels).toContain("Ben Brook")
		const plain = await entriesOf({ members: oncallMembers })
		expect(plain.labels).toContain("Omar Haddad")
		expect(Arr.some(plain.labels, Str.includes("Can't respond"))).toBe(false)
	})

	it("the target picker says what is still loading, and where to make a destination", async () => {
		const loading = await entriesOf({ destinations: null, schedules: null })
		expect(loading.labels).toEqual(expect.arrayContaining(["Loading destinations", "Loading schedules"]))
		// A failed read is said, so an empty People group is not mistaken for an org of one.
		const failed = await entriesOf({ members: null, isMembersFailed: true })
		expect(failed.labels).toContain("People could not be loaded")
		const nothing = await entriesOf({ destinations: [], members: [], schedules: [] })
		expect(nothing.html).toContain("No destinations yet.")
		expect(nothing.html).toContain('href="/alerts/routing"')
		expect(nothing.html).toContain("Create a destination")
	})
})
