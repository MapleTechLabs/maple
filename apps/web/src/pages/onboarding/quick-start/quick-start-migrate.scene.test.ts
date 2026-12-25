// The connect step's switch to move over from other tools: only in the rollout, and nothing of the rest
// of onboarding waits for data once the migration is started.
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { CopyMigrationPrompt } from "../../../queries/migration"
import { MIGRATION_AT } from "../../migration/fixture-migration"
import { MigrationMessage, WaitCopyStatus } from "../../migration/messages"
import { continueMigrating, type QuickStartState, withMigrating } from "../model/quick-start-state"
import { MigrationHandoff } from "./MigrationHandoff"
import { QuickStartMessage, SaveQuickStartState, TrackStepCompleted } from "./messages"
import { atStep, entered, KEYS, PROPS, scene, type Steps } from "./scene-fixtures"

const DONE = QuickStartMessage.Completed()
const FLAGGED = { ...PROPS, hasMigrations: true }
const STORED: QuickStartState = {
	...atStep("connect", { plan: true, stack: true }),
	stack: { languages: ["nodejs"], platforms: [] },
}
const MIGRATING: QuickStartState = { ...STORED, isMigrating: true }

const SWITCH = HtmlLocator.role("switch", { name: "Move over from my current tools too" })
const CONTINUE = HtmlLocator.role("button", { name: /^Continue/ })
const BY_HAND = HtmlLocator.role("button", { name: /Add it by hand/ })
const MIGRATE_COPY = Locator.text("in the repo you want to move")

const run = (props: typeof PROPS, state: QuickStartState, then: (s: Steps) => Steps) =>
	scene(entered(props, state, then))

describe("moving over from other tools", () => {
	it("is not offered outside the rollout, also not to a save that asked for it", async () => {
		for (const state of [STORED, MIGRATING]) {
			await expect(
				run(PROPS, state, (s) =>
					s.loaded("keys", KEYS).expect(SWITCH).toBeAbsent().expect(BY_HAND).toExist(),
				),
			).resolves.toBeUndefined()
		}
	})

	it("the switch turns the prompt into the migration's and is remembered", () =>
		expect(
			run(FLAGGED, STORED, (s) =>
				s
					.loaded("keys", KEYS)
					.expect(MIGRATE_COPY)
					.toBeAbsent()
					.click(SWITCH)
					.expectHas(
						SaveQuickStartState.make({ key: "maple-onboarding-v6-org_1", state: MIGRATING }),
					)
					.loaded("migration", null)
					.expect(MIGRATE_COPY)
					.toExist()
					.expect(BY_HAND)
					.toBeAbsent()
					.expect(CONTINUE)
					.toBeDisabled()
					.resolve(SaveQuickStartState, DONE),
			),
		).resolves.toBeUndefined())

	it("a started migration opens Continue without data, past the live screen", () =>
		expect(
			run(FLAGGED, MIGRATING, (s) =>
				s
					.loaded("keys", KEYS)
					.loaded("migration", MIGRATION_AT.waiting_for_agent)
					.click(CONTINUE)
					.expectHas(
						SaveQuickStartState.make({
							key: "maple-onboarding-v6-org_1",
							state: {
								...MIGRATING,
								activeStep: "team",
								completedSteps: { plan: true, stack: true, connect: true, live: true },
								skippedSteps: ["connect", "live"],
								connectDeferred: false,
								// The overview's setup card would wait for data.
								checklistDismissed: true,
							},
						}),
					)
					.resolve(SaveQuickStartState, DONE)
					.resolve(TrackStepCompleted, DONE),
			),
		).resolves.toBeUndefined())

	it("the switch turned off undoes the skipped steps, and otherwise changes nothing else", () => {
		expect(withMigrating(continueMigrating(MIGRATING), false)).toMatchObject({
			isMigrating: false,
			completedSteps: { plan: true, stack: true, connect: false, live: false },
			checklistDismissed: false,
		})
		// Back on the connect step, Continue again still knows what it skipped.
		const twice = withMigrating(continueMigrating(continueMigrating(MIGRATING)), false)
		expect(twice.completedSteps).toMatchObject({ connect: false, live: false })
		// Done with data of its own before: that stays done.
		const done = { ...STORED, completedSteps: { plan: true, stack: true, connect: true, live: true } }
		expect(withMigrating(continueMigrating({ ...done, isMigrating: true }), false)).toMatchObject({
			completedSteps: done.completedSteps,
		})
		expect(withMigrating(withMigrating(done, true), false)).toEqual({ ...done, isMigrating: false })
		const dismissed = { ...STORED, checklistDismissed: true }
		expect(withMigrating(dismissed, true)).toEqual({ ...dismissed, isMigrating: true })
		expect(withMigrating(withMigrating(dismissed, true), false)).toEqual({
			...dismissed,
			isMigrating: false,
		})
	})

	it("the last step ends on the migration, unless a product sent them here", async () => {
		const atTeam: QuickStartState = {
			...MIGRATING,
			activeStep: "team",
			completedSteps: { plan: true, stack: true, connect: true, live: true },
		}
		const finish = HtmlLocator.role("button", { name: "Go to the migration" })
		await expect(
			run(FLAGGED, atTeam, (s) =>
				s
					.click(finish)
					.expectHas(Navigate.make({ url: "/migration", isReplace: true }))
					.resolve(Navigate, Component.noop)
					.resolve(SaveQuickStartState, DONE)
					.resolve(TrackStepCompleted, DONE),
			),
		).resolves.toBeUndefined()
		await expect(
			run({ ...FLAGGED, redirectUrl: "/traces" }, atTeam, (s) =>
				s
					.expect(finish)
					.toBeAbsent()
					.click(HtmlLocator.role("button", { name: "Go to Acme" }))
					.expectHas(Navigate.make({ url: "/traces", isReplace: true }))
					.resolve(Navigate, Component.noop)
					.resolve(SaveQuickStartState, DONE)
					.resolve(TrackStepCompleted, DONE),
			),
		).resolves.toBeUndefined()
	})

	it("a copy asks for a code once, and shows the prompt where the browser blocks the clipboard", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(MigrationHandoff, {
						orgId: "org_1",
						requiresSession: false,
					})
					s.expect(Locator.text("Follow https://maple.dev/migrate.md"))
						.toExist()
						.click(HtmlLocator.role("button", { name: "Copy prompt" }))
						.expect(HtmlLocator.role("button", { name: /Copy prompt/ }))
						.toBeDisabled()
						.resolve(
							CopyMigrationPrompt,
							MigrationMessage.SettledPrompt({
								source: "now",
								clipboard: "refused",
								started: {
									prompt: "Migration code: maple_mg_test",
									migration: MIGRATION_AT.waiting_for_agent,
								},
								failure: null,
							}),
						)
						.expect(Locator.text("Migration code: maple_mg_test"))
						.toExist()
						.resolve(WaitCopyStatus, MigrationMessage.ElapsedCopyStatus())
				}),
			),
		).resolves.toBeUndefined())
})
