// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The team step's invitations, once an admin's team is read: a sent invitation is the
// `member_invited` product event, a refused one is not (from the Foldkit `analytics-events` test).
import { Story } from "@effect/ui/testing"
import { Effect } from "effect"
import { describe, expect, it } from "vitest"
import {
	InviteTeammate,
	LoadQuickStartState,
	PeekOAuthReturn,
	QuickStartMessage,
	TrackMemberInvited,
} from "./messages"
import { QuickStartPage } from "./QuickStartPage"
import { atStep, PROPS, scene } from "./scene-fixtures"

const atTeam = atStep("team", { plan: true, stack: true, connect: true, live: true })
const email = "grace@acme.test"

/** The team step with an admin's team read and an address typed, then submitted. */
const submitted = Effect.map(Story.make(QuickStartPage, PROPS), (s) =>
	s
		.resolve(LoadQuickStartState, QuickStartMessage.LoadedQuickStartState({ state: atTeam }))
		.resolve(PeekOAuthReturn, QuickStartMessage.Completed())
		.send(QuickStartMessage.LoadedTeam({ name: "Acme", canManage: true, invitations: [] }))
		.send(QuickStartMessage.ChangedTeammateEmail({ value: email }))
		.send(QuickStartMessage.SubmittedInvite())
		.expectHas(InviteTeammate.make({ email })),
)

describe("quick start team invitations", () => {
	it("a sent invitation tracks member_invited", () =>
		expect(
			scene(
				Effect.map(submitted, (s) =>
					s
						.resolve(InviteTeammate, QuickStartMessage.SucceededInvite({ email }))
						.expectHas(TrackMemberInvited.make())
						.resolve(TrackMemberInvited, QuickStartMessage.Completed()),
				),
			),
		).resolves.toBeDefined())

	it("a refused invitation tracks nothing", () =>
		expect(
			scene(
				Effect.map(submitted, (s) => {
					s.resolve(InviteTeammate, QuickStartMessage.FailedInvite({ message: "nope" }))
					expect(s.model.team.feedback).toEqual({ message: "nope", isError: true })
					return s.expectNone()
				}),
			),
		).resolves.toBeDefined())
})
