// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { AnomalyIncidentNotFoundError } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Array as Arr, Effect, type Scope } from "effect"
import { Combobox, ComboboxEvents } from "@maple/views/kit/Combobox"
import { LINK_COMBOBOX_ID } from "./LinkDialog"
import { describe, expect, it } from "vitest"
import { errorIssueFromV2 } from "../../../data/error-issues"
import { AnomalyPageNoDeps, ENTRY_MODEL } from "./AnomalyPage"
import {
	ANOMALY_ID,
	ANOMALY_NOW,
	anomalyIncident,
	anomalyTimeseries,
	ERROR_SPIKE,
	LINK_ISSUES,
	LINKED_ISSUE,
} from "./fixture-wire"
import { anomalyFixtureProps } from "./fixtures"
import { AnomalyMessage, SetIncidentIssue } from "./messages"
import { ShowToast } from "../../app-requests"
import { Component } from "@effect/ui"
import { ResolveThemeColors } from "@maple/views/kit/charts/ChartEnv"
import { ANOMALY_CHART_TOKENS } from "../../kit/AnomalyEvidence"

/** Runs a scene; its `expect` steps throw on a failed check, so a resolved run is a passed one. */
const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const MEMBER = Policy.grantsOf(["org:member"])
const ANALYST = Policy.grantsOf(["org:analyst"])
const MODEL = { ...ENTRY_MODEL, nowMs: ANOMALY_NOW }
const button = (name: string) => HtmlLocator.role("button", { name })
/** Every button named `name`, drawn disabled. */
const disabled = (name: string) => Locator.and(button(name), Locator.attr("disabled"))
const themed = ResolveThemeColors({ tokens: [...ANOMALY_CHART_TOKENS] })
const denial = (permission: Policy.Permission) =>
	HtmlLocator.role("group", { name: Policy.denialFor(permission).message })

/** The page on the open incident, read by a session holding `grants`. */
const given = (
	grants: ReadonlyArray<Policy.Permission>,
	overrides: Readonly<Record<string, unknown>> = {},
	options: Readonly<{ aiCardGate?: "trial"; nowMs?: number }> = {},
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(
			AnomalyPageNoDeps,
			anomalyFixtureProps("org_acme", {
				requiresSession: true,
				aiCardGate: options.aiCardGate,
			}),
		)
		s.given(
			{ ...MODEL, nowMs: options.nowMs ?? ANOMALY_NOW },
			{
				incident: anomalyIncident(overrides),
				timeseries: anomalyTimeseries(),
				grants,
			},
		)
		s.expectMount(themed)
		return s
	})

describe("anomaly page, by role", () => {
	it("an analyst reads the anomaly and sees Resolve, Link issue and Open investigation locked", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(ANALYST)
					s.expect(Locator.text("Not linked to an issue")).toExist()
					s.expect(Locator.text("Details")).toExist()
					s.expect(button("Resolve")).toBeDisabled()
					s.expect(button("Resolve anomaly")).toBeDisabled()
					// The rail's and the card's: both locked.
					s.expect(disabled("Link issue")).toHaveCount(2)
					s.expect(button("Open investigation")).toBeDisabled()
					s.expect(denial("incidents:respond")).toExist()
					s.expect(denial("investigations:run")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member is offered Resolve and an investigation", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(MEMBER)
					s.expect(button("Resolve")).toBeDisabled(false)
					s.expect(button("Resolve anomaly")).toBeDisabled(false)
					s.expect(button("Open investigation")).toBeDisabled(false)
					s.expect(Locator.text("Actions")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an analyst can open the linked issue and sees relink and unlink locked; a member can use them", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const analyst = yield* given(ANALYST, { error_issue_id: LINKED_ISSUE })
					analyst.loadFailed("linkedIssue", toLoadFailure(new Error("down")))
					analyst.expect(HtmlLocator.role("link", { name: "Open issue" })).toExist()
					analyst.expect(button("Link a different issue")).toBeDisabled()
					analyst.expect(button("Unlink issue")).toBeDisabled()
					analyst.expect(denial("incidents:respond")).toExist()
					const member = yield* given(MEMBER, { error_issue_id: LINKED_ISSUE })
					member.loadFailed("linkedIssue", toLoadFailure(new Error("down")))
					member.expect(button("Link a different issue")).toBeDisabled(false)
					member.expect(button("Unlink issue")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("on the no-card trial, a member is asked for a card while an analyst still sees the permission denial", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const member = yield* given(MEMBER, {}, { aiCardGate: "trial" })
					member.expect(HtmlLocator.role("link", { name: "Add card to use AI" })).toExist()
					member.expect(button("Open investigation")).toBeAbsent()
					// The denial wins: a card would not let an analyst start one.
					const analyst = yield* given(ANALYST, {}, { aiCardGate: "trial" })
					analyst.expect(HtmlLocator.role("link", { name: "Add card to use AI" })).toBeAbsent()
					analyst.expect(button("Open investigation")).toBeDisabled()
					analyst.expect(denial("investigations:run")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("anomaly page states", () => {
	it("a typed 404 is the not-found body, linking back to every anomaly; other failures the error state", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(AnomalyPageNoDeps, anomalyFixtureProps("org_acme"))
					s.given(MODEL, {})
					s.expectMount(themed)
					s.loadFailed(
						"incident",
						toLoadFailure(
							new AnomalyIncidentNotFoundError({
								message: "Anomaly incident not found",
								incidentId: ANOMALY_ID,
							}),
						),
					)
					s.expect(Locator.text("Anomaly not found")).toExist()
					// It may be resolved: the way back lists every anomaly, not only open ones.
					s.expect(HtmlLocator.role("link", { name: /Back to anomalies/ })).toHaveAttribute(
						"href",
						"/alerts?signal=anomaly&anomalyStatus=all",
					)
					const failed = yield* HtmlScene.make(AnomalyPageNoDeps, anomalyFixtureProps("org_acme"))
					failed.given(MODEL, {})
					failed.expectMount(themed)
					failed.loadFailed("incident", toLoadFailure(new Error("down")))
					failed.expect(Locator.text("Couldn't load anomaly")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an open incident that went quiet reads as stale once the clock moves on", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const fresh = yield* given(MEMBER)
					fresh.expect(Locator.text("Stale · last seen")).toBeAbsent()
					const later = yield* given(MEMBER, {}, { nowMs: ANOMALY_NOW + 30 * 86_400_000 })
					later.expect(Locator.text("Stale · last seen")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("each grouped error fingerprint renders once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(MEMBER, ERROR_SPIKE)
					s.expect(Locator.text("Grouped errors · 2")).toExist()
					// The second fingerprint's last value appears in its one row only.
					s.expect(Locator.text("19 occurrences / 30m")).toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("anomaly link dialog", () => {
	// The palette's own keys (ArrowDown, Enter) are the kit Combobox's, covered by its scene test;
	// here the page hears what the palette reports: the query it filters by and the pick.
	it("a query filters the issues, and a pick links the issue", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(MEMBER)
					s.click(
						Locator.inside(
							Locator.attr("aria-labelledby", "linked-issue-heading"),
							button("Link issue"),
						),
					)
					s.loaded("linkIssues", LINK_ISSUES)
					const timeout = errorIssueFromV2(Arr.getUnsafe(LINK_ISSUES, 1)).id
					s.childEmit(
						Combobox,
						`${LINK_COMBOBOX_ID}-1`,
						ComboboxEvents.ChangedInput({ value: "Timeout" }),
					)
					s.expect(HtmlLocator.role("option", { name: /ConnectionTimeout/ })).toExist()
					s.expect(HtmlLocator.role("option", { name: /NullPointer/ })).toBeAbsent()
					s.childEmit(
						Combobox,
						`${LINK_COMBOBOX_ID}-1`,
						ComboboxEvents.ChangedValue({ value: String(timeout) }),
					)
					s.expectHas(SetIncidentIssue)
					expect(s.pending[0]?.command.args).toEqual({ id: ANOMALY_ID, issueId: timeout })
					s.resolve(
						SetIncidentIssue,
						AnomalyMessage.FailedSetIssue({
							issueId: timeout,
							failure: toLoadFailure(new Error("down")),
						}),
					)
					s.expectHas(ShowToast).resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
