// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { V2AlertMaintenanceWindow, V2AlertSilence } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import {
	disabledWindow,
	endedWindow,
	populatedWindows,
	runningWindow,
	silenceOf,
	silencesWithWindows,
	weeklyWindow,
} from "../model/shared/maintenance-test-fixtures"
import { windowPublicId, windowSilencesHref } from "../model/shared/maintenance-windows"
import { alertsHref } from "../../../kit/alert-links"
import { type HubAt, ruleRow } from "../../../kit/alert-test-rows"
import { Navigate, ShowToast } from "../../../app-requests"
import { windowMenuId } from "./def"
import { HubMessage as Msg } from "./messages"
import { button, given, link, run, story, text } from "./scene"
import { ENGINEER, LOADED, MEMBER } from "./states"
import { DeleteWindow, ToggleWindow } from "./writes"

/** The running window's next occurrence, written ahead and not yet started. */
const scheduledWindowSilence = silenceOf(5, {
	reason: "Maintenance: Checkout v3 migration (part 2)",
	startMin: 120,
	endMin: 180,
	window: runningWindow,
})

const answersOn = (
	at: HubAt,
	options: Readonly<{
		grants?: ReadonlyArray<Policy.Permission>
		windows: ReadonlyArray<V2AlertMaintenanceWindow>
		silences?: ReadonlyArray<V2AlertSilence>
	}>,
) => ({
	...LOADED,
	at,
	grants: options.grants ?? ENGINEER,
	rules: [ruleRow(1, { name: "Checkout error rate" })],
	windows: { ok: options.windows },
	silences: Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(options.silences), (silences) => ({ ok: silences })),
	),
})

const onMaintenance = (windows: ReadonlyArray<V2AlertMaintenanceWindow>, grants = ENGINEER) =>
	given(answersOn({ tab: "maintenance" }, { windows, grants }))
const switchNamed = (name: string) => HtmlLocator.role("switch", { name })

const enabledQueries = (s: { readonly queryInfo: ReadonlyArray<{ name: string; args: unknown }> }) =>
	Arr.map(
		Arr.filter(s.queryInfo, (info) => info.args !== undefined),
		(info) => info.name,
	)

describe("alerts hub, Maintenance tab", () => {
	it("reads the windows only while the Maintenance or Silences tab is open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const maintenance = yield* onMaintenance([])
					expect(enabledQueries(maintenance)).toContain("windows")
					const silences = yield* given(
						answersOn({ tab: "silences" }, { windows: [], silences: [] }),
					)
					expect(enabledQueries(silences)).toContain("windows")
					const rules = yield* given({ ...LOADED, at: { tab: "rules" } })
					expect(enabledQueries(rules)).not.toContain("windows")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("lists weekly, running, disabled and ended windows with their schedule and next run", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onMaintenance(populatedWindows)
					s.expect(text("Nightly database backup")).toExist()
					s.expect(text(/^Weekly, Mon and Thu at .+ for 2h \(Europe\/Berlin\)$/u)).toExist()
					s.expect(
						text(/^service checkout · service payments · env production · Next Oct 5, /u),
					).toExist()
					s.expect(text("Checkout v3 migration")).toExist()
					s.expect(text("Running")).toExist()
					s.expect(text(/^rule Checkout error rate · env production · Running until /u)).toExist()
					s.expect(text(/^Once, Sep 25, .+ to Sep 25, /u)).toExist()
					s.expect(text("tag infra · No more occurrences")).toExist()
					s.expect(text("tag db · Disabled")).toExist()
					s.expect(switchNamed("Enable Weekend reindex")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an ended one-off window says so and offers no switch to turn it on", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onMaintenance([endedWindow, weeklyWindow])
					s.expect(text("Ended")).toExist()
					s.expect(switchNamed("Disable Datacenter move")).toHaveAttribute("aria-disabled", "true")
					s.expect(switchNamed("Disable Nightly database backup")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a window change reads the windows and the silences again, the window's occurrences included", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn({ tab: "maintenance" }, { windows: [weeklyWindow] }))
					s.send(Msg.ClickedToggleWindow({ windowId: weeklyWindow.id })).expectExact(
						ToggleWindow.make({ windowId: weeklyWindow.id, enabled: false }),
					)
					s.keepPending(ToggleWindow)
					// One flip at a time.
					s.send(Msg.ClickedToggleWindow({ windowId: weeklyWindow.id })).expectExact(ToggleWindow)
					s.resolve(
						ToggleWindow,
						Msg.SucceededToggleWindow({ window: { ...weeklyWindow, enabled: false } }),
					)
					s.expectExact(
						ShowToast.make({
							type: "success",
							title: "Maintenance window disabled",
							description: "",
						}),
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
		// The write invalidates the windows and every silence read (`ToggleWindow`'s `invalidates`):
		// following the row's Occurrences link lands on the Silences tab filtered to the window.
		expect(windowSilencesHref(weeklyWindow.id)).toContain(`window=${windowPublicId(weeklyWindow.id)}`)
	})

	it("marks only windows whose baseline exclusion applies", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const named = yield* onMaintenance([weeklyWindow])
					named.expect(text("Excluded from baselines")).toExist()
					const tagged = yield* onMaintenance([
						{ ...weeklyWindow, matchers: { tags: ["db"] }, exclude_from_baselines: true },
					])
					tagged.expect(text("Excluded from baselines")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an org without windows explains them and offers the first one, locked for a member", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onMaintenance([])
					s.expect(text("No maintenance windows yet")).toExist()
					s.expect(button("Create window")).toExist()
					s.expect(button("New window")).toBeAbsent()
					const member = yield* onMaintenance([], MEMBER)
					member.expect(button("Create window")).toBeDisabled()
					member
						.expect(
							HtmlLocator.role("group", { name: Policy.denialFor("alerts:manage").message }),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("delete asks first, then sends the delete once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn({ tab: "maintenance" }, { windows: [endedWindow] }))
					s.send(
						Msg.PickedRowAction({ menuId: windowMenuId(endedWindow.id), value: "delete" }),
					).expectNone()
					expect(s.model.confirmDeleteWindowId).toBe(endedWindow.id)
					s.send(Msg.ClickedConfirmDeleteWindow()).expectExact(
						DeleteWindow.make({ windowId: endedWindow.id }),
					)
					s.keepPending(DeleteWindow)
					s.send(Msg.ClickedConfirmDeleteWindow()).expectExact(DeleteWindow)
					s.resolve(DeleteWindow, Msg.SucceededDeleteWindow())
					s.expectExact(
						ShowToast.make({
							type: "success",
							title: "Maintenance window deleted",
							description: "",
						}),
					)
					expect(s.model.confirmDeleteWindowId).toBeNull()
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each window links to its occurrences on the Silences tab", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onMaintenance([weeklyWindow])
					s.expect(link("Occurrences")).toHaveAttribute("href", windowSilencesHref(weeklyWindow.id))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("New window opens the dialog, but only once the clock is read", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn({ tab: "maintenance" }, { windows: [weeklyWindow] }))
					s.send(Msg.ClickedNewWindow())
					expect(s.model.windowDialog).toEqual({ window: null })
					const early = yield* given({
						...answersOn({ tab: "maintenance" }, { windows: [weeklyWindow] }),
						model: { nowMs: null },
					})
					early.expect(button("New window")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("alerts hub, Silences tab with maintenance windows", () => {
	it("filters to one window's silences and shows a removable chip naming it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						answersOn(
							{ tab: "silences", window: windowPublicId(weeklyWindow.id) },
							{ windows: populatedWindows, silences: silencesWithWindows },
						),
					)
					s.expect(text("Window: Nightly database backup")).toExist()
					s.expect(text("Maintenance: Nightly database backup (Snapshot and vacuum)")).toExist()
					s.expect(text("Deploying payments v2.3")).toBeAbsent()
					s.expect(text("Maintenance: Checkout v3 migration")).toBeAbsent()
					s.click(button("Remove Window: Nightly database backup")).expectExact(
						Navigate.make({ url: alertsHref({}, "silences"), isReplace: false }),
					)
					s.resolve(Navigate, Component.noop)
					// The route without the param reads every silence and drops the chip.
					const all = yield* given(
						answersOn(
							{ tab: "silences" },
							{ windows: populatedWindows, silences: silencesWithWindows },
						),
					)
					expect(Arr.findFirst(all.queryInfo, (info) => info.name === "silences")).toMatchObject({
						value: { args: { windowId: null } },
					})
					all.expect(text(/^Window: /u)).toBeAbsent()
					all.expect(text("Deploying payments v2.3")).toExist()
					all.expect(text("Maintenance: Checkout v3 migration")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a window's silences say which window manages them and offer no end or cancel", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						answersOn(
							{ tab: "silences" },
							{
								windows: populatedWindows,
								silences: [...silencesWithWindows, scheduledWindowSilence],
							},
						),
					)
					s.expect(text("Managed by Checkout v3 migration")).toExist()
					// The scheduled occurrence is listed but offers no Cancel; the manual silence still ends.
					s.expect(text("Maintenance: Checkout v3 migration (part 2)")).toExist()
					s.expect(button("End now")).toExist()
					s.expect(button("Cancel")).toBeAbsent()
					const running = yield* given(
						answersOn(
							{ tab: "silences", window: windowPublicId(runningWindow.id) },
							{ windows: populatedWindows, silences: silencesWithWindows },
						),
					)
					running.expect(text("Managed by Checkout v3 migration")).toExist()
					running.expect(button("End now")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a window with no occurrences written yet says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						answersOn(
							{ tab: "silences", window: windowPublicId(disabledWindow.id) },
							{ windows: populatedWindows, silences: silencesWithWindows },
						),
					)
					s.expect(text("Window: Weekend reindex")).toExist()
					s.expect(text("No occurrences listed")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
