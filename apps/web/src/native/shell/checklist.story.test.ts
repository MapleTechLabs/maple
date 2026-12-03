// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The reward pill's behaviour, ported from `shell/clerk-shell.test.ts` ("onboarding reward pill"): one read
// in flight, the pointer retired on open, one claim at a time with its claimed beat, a claim's own read after
// a read in flight, and a navigation re-reading only a stale in-progress answer.
import { Story } from "@effect/ui/testing"
import type { V2OnboardingChecklist } from "@maple/domain/http/v2"
import { Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import { checklistOf } from "./checklist-fixtures"
import {
	ChecklistMessage,
	ClaimReward,
	LoadChecklist,
	LoadChecklistViewer,
	OnboardingChecklistNoDeps,
	SaveRewardSeen,
} from "./OnboardingChecklist"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS = { orgId: "org_1", path: "/" }
const SEEN_KEY = "maple-onboarding-reward-seen-v3-org_1:user_1"

const landed = (status: V2OnboardingChecklist["status"], nowMs = 0) =>
	ChecklistMessage.SucceededLoadChecklist({ checklist: checklistOf(status, [true]), nowMs })

/** The org's first read and its viewer, both answered: a claimable checklist, pointer not yet seen. */
const loaded = Effect.gen(function* () {
	const s = yield* Story.make(OnboardingChecklistNoDeps, PROPS)
	s.expectExact(LoadChecklist.make(), LoadChecklistViewer.make())
		.resolve(LoadChecklist, landed("claimable"))
		.resolve(
			LoadChecklistViewer,
			ChecklistMessage.LoadedViewer({ grants: ["billing:manage"], seenKey: SEEN_KEY, isSeen: false }),
		)
	return s
})

describe("onboarding reward pill", () => {
	it("opening the checklist re-reads it and retires the pointer for good", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded
				s.send(ChecklistMessage.RequestedOpen()).expectExact(
					LoadChecklist.make(),
					SaveRewardSeen.make({ key: SEEN_KEY }),
				)
				assert.isTrue(s.model.isSeen)
				s.resolve(LoadChecklist, landed("claimable")).resolve(
					SaveRewardSeen,
					ChecklistMessage.CompletedSaveSeen(),
				)
			}),
		))

	it("an admin's claim runs once, then the popover keeps its claimed beat until it closes", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded
				s.send(ChecklistMessage.ClickedClaim()).expectExact(ClaimReward.make())
				s.keepPending(ClaimReward)
					.send(ChecklistMessage.ClickedClaim())
					.expectExact(ClaimReward.make())
				s.resolve(ClaimReward, ChecklistMessage.SucceededClaim()).expectExact(LoadChecklist.make())
				assert.isTrue(s.model.isJustClaimed)
				assert.isFalse(s.model.isClaimPending)
				s.resolve(LoadChecklist, landed("claimed")).send(ChecklistMessage.ClickedDone())
				assert.isFalse(s.model.isJustClaimed)
			}),
		))

	it("only one read is in flight: a second open waits for the first to land", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded
				s.send(ChecklistMessage.RequestedOpen()).resolve(
					SaveRewardSeen,
					ChecklistMessage.CompletedSaveSeen(),
				)
				s.keepPending(LoadChecklist)
					.send(ChecklistMessage.RequestedClose())
					.send(ChecklistMessage.RequestedOpen())
					.expectExact(LoadChecklist.make())
				// Once it lands the popover reads again, and so does a failed read.
				s.resolve(LoadChecklist, ChecklistMessage.FailedLoadChecklist())
					.send(ChecklistMessage.RequestedClose())
					.send(ChecklistMessage.RequestedOpen())
					.expectExact(LoadChecklist.make())
					.resolve(LoadChecklist, landed("claimable"))
				assert.isFalse(s.model.isLoading)
			}),
		))

	it("a claim that lands during a read is read again after it, not beside it", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded
				s.send(ChecklistMessage.ClickedClaim())
					.resolve(ClaimReward, ChecklistMessage.SucceededClaim())
					.keepPending(LoadChecklist)
					.send(ChecklistMessage.RequestedOpen())
					.resolve(SaveRewardSeen, ChecklistMessage.CompletedSaveSeen())
				// The open asked for no second read beside the claim's.
				s.expectExact(LoadChecklist.make())
				s.resolve(LoadChecklist, landed("claimed")).expectExact()
				assert.strictEqual(s.model.checklist?.status, "claimed")
			}),
		))

	it("a navigation re-reads an in-progress checklist once it is stale, and a burst reads once", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(OnboardingChecklistNoDeps, PROPS)
				s.resolve(LoadChecklist, landed("in_progress")).resolve(
					LoadChecklistViewer,
					ChecklistMessage.LoadedViewer({ grants: [], seenKey: SEEN_KEY, isSeen: true }),
				)
				// Pages opened within seconds of the read reuse its answer.
				s.send(ChecklistMessage.TickedClock({ nowMs: 29_000 }))
					.send(ChecklistMessage.Navigated())
					.expectExact()
				// A stale answer is read again, and the pages opened while that read is out add nothing.
				s.send(ChecklistMessage.TickedClock({ nowMs: 30_000 }))
					.send(ChecklistMessage.Navigated())
					.expectExact(LoadChecklist.make())
					.keepPending(LoadChecklist)
					.send(ChecklistMessage.Navigated())
					.expectExact(LoadChecklist.make())
				// Its answer is fresh again from the clock it landed at.
				s.resolve(LoadChecklist, landed("in_progress", 30_000))
					.send(ChecklistMessage.TickedClock({ nowMs: 40_000 }))
					.send(ChecklistMessage.Navigated())
					.expectExact()
				assert.strictEqual(s.model.readAtMs, 30_000)
			}),
		))

	it("a navigation never re-reads a checklist that is not in progress", () =>
		story(
			Effect.gen(function* () {
				const s = yield* loaded
				s.send(ChecklistMessage.TickedClock({ nowMs: 600_000 }))
					.send(ChecklistMessage.Navigated())
					.expectExact()
				assert.isFalse(s.model.isLoading)
			}),
		))
})
