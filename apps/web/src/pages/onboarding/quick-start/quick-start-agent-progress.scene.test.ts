// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The agent's run on the connect step and how it is polled, ported from the Foldkit scene test
// `quick-start-agent-progress` (its update-level polling tests become scenes on the component).
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import type { V2OnboardingAgentRun } from "@maple/domain/http/v2"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import { labAgentRun } from "../../../lab/onboarding-agent-fixture"
import { AgentMessage, LoadAgentRun, ResolveArm, TrackAgentEvent } from "./agent-messages"
import { AgentHandoff } from "./AgentHandoff"
import { scene } from "./scene-fixtures"

/** The agent tab shown, its first read answering `run` (or failing). */
const shown = (run: V2OnboardingAgentRun | null | "failed") =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AgentHandoff, {
			surface: "connect_step",
			publicKey: "maple_pk_test",
			showsProgress: true,
			isCompact: false,
		})
		s.resolve(ResolveArm, AgentMessage.ResolvedArm({ arm: "handoff" }))
			.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
			.resolve(
				LoadAgentRun,
				run === "failed" ? AgentMessage.FailedLoadRun() : AgentMessage.SucceededLoadRun({ run }),
			)
		return s
	})

type Shown = Effect.Success<ReturnType<typeof shown>>

const runPoll = (run: V2OnboardingAgentRun) => `agent-run-poll:${JSON.stringify(`run:${run.created_at}`)}`

/** One tick of the open run's poll, its read answering `next`. */
const polled = (s: Shown, open: V2OnboardingAgentRun, next: V2OnboardingAgentRun) =>
	s
		.subscription(runPoll(open), AgentMessage.ElapsedPoll())
		.resolve(LoadAgentRun, AgentMessage.SucceededLoadRun({ run: next }))

const tracked = (event: "onboarding_agent_run_reported" | "onboarding_agent_run_completed") =>
	TrackAgentEvent.make({ event, surface: "connect_step", hasHandoffCode: null })

const WAITING = labAgentRun("waiting")

describe("agent progress", () => {
	it("a waiting run says so and lists every stage as pending", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown(WAITING)
					s.expect(HtmlLocator.role("region", { name: "Agent progress" }))
						.toExist()
						.expect(
							Locator.text(
								"Waiting for your agent to sign in. If it can't run the Maple CLI, setup still works, but progress won't show here.",
							),
						)
						.toExist()
						.expect(Locator.text("Connect agent"))
						.toExist()
						.expect(Locator.text("Prepare production"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("the poll shows the agent's stages and notes as it reports, then the verification trace", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown(WAITING)
					polled(s, WAITING, labAgentRun("progress"))
						.expectHas(tracked("onboarding_agent_run_reported"))
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.expect(Locator.text("Your agent is setting up Maple."))
						.toExist()
						.expect(Locator.text("The dev server would not start on port 3000"))
						.toExist()
						.expect(Locator.attr("data-state", "failed"))
						.toHaveCount(1)
						.expect(Locator.attr("data-state", "active"))
						.toHaveCount(1)
						// The glyphs are hidden from screen readers; each row says its state in words.
						.expect(Locator.text(", needs attention"))
						.toExist()
						.expect(Locator.text(", in progress"))
						.toExist()
					polled(s, labAgentRun("progress"), labAgentRun("completed"))
						.expectHas(tracked("onboarding_agent_run_completed"))
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.expect(HtmlLocator.role("link", { name: "Open the verification trace" }))
						.toHaveAttribute("href", "/traces/4bf92f3577b34da6a3ce929d0e0e4736")
						.expect(Locator.attr("data-state", "skipped"))
						.toHaveCount(1)
				}),
			),
		).resolves.toBeUndefined())

	it("an expired or failed run says so in one sentence", () =>
		expect(
			Promise.all([
				scene(
					Effect.gen(function* () {
						const s = yield* shown(WAITING)
						polled(s, WAITING, labAgentRun("expired"))
							.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
							.expect(
								Locator.text(
									"This run ran out of time before your agent finished. Copy the prompt again to start over.",
								),
							)
							.toExist()
					}),
				),
				// No agent ever signed in: the code lapsed, so the line says to copy a new one.
				scene(
					Effect.gen(function* () {
						const s = yield* shown(WAITING)
						polled(s, WAITING, { ...WAITING, status: "expired" })
							.expect(
								Locator.text(
									"Your agent never checked in, and this code has expired. Copy the prompt again for a new one.",
								),
							)
							.toExist()
					}),
				),
				scene(
					Effect.gen(function* () {
						const s = yield* shown(WAITING)
						polled(s, WAITING, { ...labAgentRun("progress"), status: "failed" })
							.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
							.expect(
								Locator.text(
									"Your agent stopped before setup finished. Copy the prompt again to start over.",
								),
							)
							.toExist()
					}),
				),
			]),
		).resolves.toHaveLength(3))

	it("no run yet shows the prompt alone", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown(null)
					s.expect(Locator.text("Agent progress")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})

const pollsOf = (s: Shown) => s.current.subscriptions()

describe("agent run polling", () => {
	it("the poll follows an open run and stops once the run is closed", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown(WAITING)
					expect(pollsOf(s)).toEqual([runPoll(WAITING)])
					polled(s, WAITING, labAgentRun("completed"))
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
					expect(pollsOf(s)).toEqual([])
				}),
			),
		).resolves.toBeUndefined())

	it("while no run is known the step's poll reads, so a run started elsewhere shows up", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown("failed")
					expect(pollsOf(s)).toEqual(['agent-run-poll:"first-run"'])
					s.subscription('agent-run-poll:"first-run"', AgentMessage.ElapsedPoll())
						.resolve(LoadAgentRun, AgentMessage.SucceededLoadRun({ run: WAITING }))
						.expect(HtmlLocator.role("region", { name: "Agent progress" }))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("after the API says there is no run, polls stop reading until a copy starts one", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown(null)
					expect(pollsOf(s)).toEqual([])
				}),
			),
		).resolves.toBeUndefined())

	it("a finished run from an earlier visit is not shown and stops the reads too", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown(labAgentRun("completed"))
					s.expect(Locator.text("Agent progress")).toBeAbsent()
					expect(pollsOf(s)).toEqual([])
				}),
			),
		).resolves.toBeUndefined())

	it("a slow read of the same run from before its latest report is dropped, and nothing is tracked twice", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown(WAITING)
					polled(s, WAITING, labAgentRun("progress")).resolve(
						TrackAgentEvent,
						AgentMessage.CompletedTrack(),
					)
					polled(s, labAgentRun("progress"), WAITING)
						.expectNone()
						.expect(Locator.text("Your agent is setting up Maple."))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("an older run read mid-copy does not replace the newer one", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shown(WAITING)
					polled(s, WAITING, { ...labAgentRun("progress"), created_at: "2026-11-21T10:00:00.000Z" })
						.expectNone()
						.expect(Locator.text("Your agent is setting up Maple."))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())
})
