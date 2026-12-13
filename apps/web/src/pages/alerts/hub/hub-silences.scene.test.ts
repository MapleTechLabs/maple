// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AlertRuleId, AlertSilenceId } from "@maple/domain/http"
import { AlertMaintenanceWindowPublicId, type V2AlertSilence } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { DateTime, Effect, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { type HubAt, NOW, ruleRow } from "../../../kit/alert-test-rows"
import { ShowToast } from "../../../app-requests"
import { silenceSuggestionsOf } from "./derive"
import { HubMessage as Msg } from "./messages"
import { button, given, run, story, text } from "./scene"
import { ENGINEER, LOADED, MEMBER } from "./states"
import { DismissHubSheet, EndSilence, PushHubSheet } from "./writes"
import { SilenceDialogEvents } from "../silence-dialog/messages"
import { SilenceDialogNoDeps } from "../silence-dialog/SilenceDialog"

const asSilenceId = Schema.decodeSync(AlertSilenceId)
const asRuleId = Schema.decodeSync(AlertRuleId)
const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms))
const SILENCE_ID = asSilenceId("22222222-2222-4222-8222-222222222222")
const SILENCES_URL = "/alerts/silences"

const silence = (
	overrides: Partial<Omit<V2AlertSilence, "maintenance_window_id">> & {
		readonly startMin: number
		readonly endMin: number
	},
): V2AlertSilence => {
	const { startMin, endMin, ...rest } = overrides
	return {
		id: SILENCE_ID,
		object: "alert_silence",
		reason: "Deploying checkout v2.3",
		matchers: { services: ["checkout"] },
		status: "active",
		starts_at: iso(NOW + startMin * 60_000),
		ends_at: iso(NOW + endMin * 60_000),
		maintenance_window_id: null,
		created_by: "user_1",
		created_at: iso(NOW),
		updated_at: iso(NOW),
		...rest,
	}
}

const answersOn = (
	grants: ReadonlyArray<Policy.Permission>,
	silences: ReadonlyArray<V2AlertSilence>,
	at: HubAt = { tab: "silences" },
) => ({ ...LOADED, at, grants, rules: undefined, silences: { ok: silences }, windows: { ok: [] } })

const onSilences = (grants: ReadonlyArray<Policy.Permission>, silences: ReadonlyArray<V2AlertSilence>) =>
	given(answersOn(grants, silences))

const panel = HtmlLocator.role("dialog", { name: "Silence notifications" })
const PANEL_KEY = "alerts-silence-0"

describe("alerts hub, Silences tab", () => {
	it("an org without silences explains them and offers the first one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSilences(ENGINEER, [])
					s.expect(text("No silences yet")).toExist()
					s.expect(button("New silence")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("groups silences by where they stand, with their window and scope", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSilences(ENGINEER, [
						silence({ startMin: -10, endMin: 50 }),
						silence({
							id: asSilenceId("33333333-3333-4333-8333-333333333333"),
							reason: "Database migration",
							matchers: { tags: ["db"] },
							startMin: 120,
							endMin: 180,
						}),
					])
					s.expect(text("Deploying checkout v2.3")).toExist()
					s.expect(text(/Until .+ · service checkout/u)).toExist()
					s.expect(text(/tag db/u)).toExist()
					s.expect(button("End now")).toExist()
					s.expect(button("Cancel")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a maintenance window's silence names its window instead of offering to end it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSilences(ENGINEER, [
						{
							...silence({ startMin: -10, endMin: 50, reason: "Maintenance: Nightly DB" }),
							maintenance_window_id: Schema.decodeSync(AlertMaintenanceWindowPublicId)(
								"mw_23WPYrFnzjC78LcewZBWTvw",
							),
						},
					])
					s.expect(text("Maintenance: Nightly DB")).toExist()
					s.expect(text("Managed by a maintenance window")).toExist()
					s.expect(button("End now")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("ending a silence sends it once and a member sees End now locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn(ENGINEER, [silence({ startMin: -10, endMin: 50 })]))
					s.send(Msg.ClickedEndSilence({ silenceId: SILENCE_ID })).expectExact(
						EndSilence.make({ silenceId: SILENCE_ID }),
					)
					s.keepPending(EndSilence)
					s.send(Msg.ClickedEndSilence({ silenceId: SILENCE_ID })).expectExact(EndSilence)
					s.resolve(
						EndSilence,
						Msg.SucceededEndSilence({
							silence: silence({ startMin: -10, endMin: 0, status: "ended" }),
						}),
					)
					s.resolve(ShowToast, Component.noop)
					const member = yield* onSilences(MEMBER, [silence({ startMin: -10, endMin: 50 })])
					member.expect(button("End now")).toBeDisabled()
					member.expect(button("New silence")).toBeDisabled()
					member
						.expect(
							HtmlLocator.role("group", { name: Policy.denialFor("alerts:manage").message }),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("confirms a cancelled scheduled silence as cancelled, an ended active one as ended", async () => {
		const toast = (title: string) => ShowToast.make({ type: "success", title, description: "" })
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn(ENGINEER, [silence({ startMin: 60, endMin: 120 })]))
					s.send(
						Msg.SucceededEndSilence({
							silence: silence({ startMin: 0, endMin: 0, status: "ended" }),
						}),
					).expectExact(toast("Silence cancelled"))
					s.resolve(ShowToast, Component.noop)
					s.send(
						Msg.SucceededEndSilence({
							silence: silence({ startMin: -30, endMin: 0, status: "ended" }),
						}),
					).expectExact(toast("Silence ended"))
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("names a cancelled silence as cancelled, and a rule scope before rules sync", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* onSilences(ENGINEER, [
						silence({ startMin: -5, endMin: -5, status: "ended" }),
						silence({
							id: asSilenceId("44444444-4444-4444-8444-444444444444"),
							reason: "Rule only",
							matchers: { rule_ids: [asRuleId("11111111-1111-4111-8111-111111111111")] },
							startMin: -10,
							endMin: 50,
						}),
					])
					s.expect(text(/^Cancelled /u)).toExist()
					// The row's badge agrees with its window line: a silence that never ran did not end.
					s.expect(text("Cancelled")).toExist()
					s.expect(Locator.text("Ended", { exact: true })).toBeAbsent()
					s.expect(text(/· 1 rule$/u)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("alerts hub, silence side panel", () => {
	it("New silence opens the panel through the URL, as a history entry on this section", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(answersOn(ENGINEER, []))
					s.click(button("New silence")).expectExact(
						PushHubSheet.make({ href: SILENCES_URL, id: "silence" }),
					)
					s.resolve(PushHubSheet, Component.noop)
					// Not yet: the panel follows the URL.
					s.expect(panel).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the URL opens it, for a viewer who may save, once the clock is read", async () => {
		const linked = answersOn(ENGINEER, [], { tab: "silences", sheet: "silence" })
		await expect(
			run(
				Effect.gen(function* () {
					// The panel is a child the scene does not draw: it is there when its Closed reaches the hub.
					const open = yield* given(linked)
					open.childEmit(SilenceDialogNoDeps, PANEL_KEY, SilenceDialogEvents.Closed()).expectExact(
						DismissHubSheet,
					)
					open.resolve(DismissHubSheet, Component.noop)
					const early = yield* given({ ...linked, model: { nowMs: null } })
					expect(() =>
						early.childEmit(SilenceDialogNoDeps, PANEL_KEY, SilenceDialogEvents.Closed()),
					).toThrow()
					const member = yield* given({ ...linked, grants: MEMBER })
					expect(() =>
						member.childEmit(SilenceDialogNoDeps, PANEL_KEY, SilenceDialogEvents.Closed()),
					).toThrow()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the chips inputs suggest what the org's rules name", () => {
		expect(
			silenceSuggestionsOf(
				[
					ruleRow(1, { service_names_json: ["checkout"], tags_json: ["db"] }),
					ruleRow(2, {
						service_names_json: ["payments", "checkout"],
						environments_json: ["staging"],
					}),
				],
				null,
			),
		).toEqual({
			services: ["checkout", "payments"],
			environments: ["production", "staging"],
			tags: ["db"],
		})
	})

	it("a member's link loses its `?sheet=` once the grants say so, replaced away", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(answersOn(MEMBER, [], { tab: "silences", sheet: "silence" }))
					s.expect(panel).toBeAbsent()
					s.subscription(
						'alerts-hub-dropped-sheet:"silence"',
						Msg.DroppedSheet({ sheet: "silence" }),
					)
					s.expectExact(
						DismissHubSheet.make({ href: `${SILENCES_URL}?sheet=silence`, id: "silence" }),
					)
					s.resolve(DismissHubSheet, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a `?sheet=` that opens nothing is replaced away: another section's panel, or a made-up one", async () => {
		const dropped = (at: HubAt) =>
			Effect.gen(function* () {
				const s = yield* given(answersOn(ENGINEER, [], at))
				s.expect(panel).toBeAbsent()
				const sheet = at.sheet ?? ""
				s.subscription(
					`alerts-hub-dropped-sheet:${JSON.stringify(sheet)}`,
					Msg.DroppedSheet({ sheet }),
				)
				return s
			})
		await expect(
			run(
				Effect.gen(function* () {
					const rules = yield* dropped({ tab: "rules", sheet: "silence" })
					rules.expectExact(
						DismissHubSheet.make({ href: "/alerts/rules?sheet=silence", id: "silence" }),
					)
					rules.resolve(DismissHubSheet, Component.noop)
					const inbox = yield* dropped({ sheet: "silence" })
					inbox.expectExact(DismissHubSheet.make({ href: "/alerts?sheet=silence", id: "silence" }))
					inbox.resolve(DismissHubSheet, Component.noop)
					const bogus = yield* dropped({ tab: "silences", sheet: "bogus" })
					bogus.expectExact(
						DismissHubSheet.make({ href: `${SILENCES_URL}?sheet=bogus`, id: "bogus" }),
					)
					bogus.resolve(DismissHubSheet, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Cancel and Escape close it and take `?sheet=` off the URL; a tick before the URL lands leaves it closed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn(ENGINEER, [], { tab: "silences", sheet: "silence" }))
					s.send(Msg.ClosedSilenceDialog()).expectExact(
						DismissHubSheet.make({ href: `${SILENCES_URL}?sheet=silence`, id: "silence" }),
					)
					s.resolve(DismissHubSheet, Component.noop)
					expect(s.model.isSilenceDismissed).toBe(true)
					s.send(Msg.TickedClock({ nowMs: NOW + 30_000 }))
					expect(s.model.isSilenceDismissed).toBe(true)
					// The URL change lands: the next New silence opens a fresh form.
					s.send(Msg.ClearedSheet())
					expect(s.model.isSilenceDismissed).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("saving closes the panel, clears the URL and says so; the save reads the list again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story(answersOn(ENGINEER, [], { tab: "silences", sheet: "silence" }))
					const openings = s.model.openings
					s.send(Msg.CreatedSilence()).expectExact(
						DismissHubSheet.make({ href: `${SILENCES_URL}?sheet=silence`, id: "silence" }),
						ShowToast.make({ type: "success", title: "Alerts silenced", description: "" }),
					)
					s.resolve(DismissHubSheet, Component.noop)
					s.resolve(ShowToast, Component.noop)
					expect(s.model.isSilenceDismissed).toBe(true)
					// The URL change lands; reopened, the panel mounts a fresh form.
					s.props((props) => ({ ...props, search: {} }))
					s.send(Msg.ClearedSheet())
					s.send(Msg.ClickedNewSilence()).expectExact(PushHubSheet)
					s.resolve(PushHubSheet, Component.noop)
					expect(s.model.openings).toBe(openings + 1)
				}),
			),
		).resolves.toBeUndefined()
	})
})
