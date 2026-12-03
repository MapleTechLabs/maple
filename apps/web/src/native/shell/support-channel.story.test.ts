// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The support channel dialog's behaviour, ported from `shell/clerk-shell.test.ts` ("support channel"):
// the channel is read when the dialog opens, one invite runs at a time, a sent invite shows the outcome
// and refreshes the read, and closing forgets the outcome.
import { Story } from "@effect/ui/testing"
import type { V2SupportChannel } from "@maple/domain/http/v2"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, type Scope } from "effect"
import { assert, describe, it } from "vitest"
import {
	InviteToSupportChannel,
	SupportChannelDialogNoDeps,
	SupportChannelEvents,
	SupportChannelMessage,
} from "./SupportChannelDialog"

const story = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const channel: V2SupportChannel = {
	object: "support_channel",
	status: "active",
	channel_name: "maple-acme",
	slack_url: "https://slack.com/app_redirect?channel=C0123",
	created_at: null,
	invited_email: null,
}

const closed = { orgId: "org_1", open: false, email: "jane@acme.com" }
const opened = { ...closed, open: true }

describe("support channel dialog", () => {
	it("reads the channel only once the dialog is open", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(SupportChannelDialogNoDeps, closed)
				// A query whose args are `undefined` is disabled.
				assert.deepStrictEqual(
					Arr.map(s.queryInfo, (query) => query.args),
					[undefined],
				)
				s.props(opened)
				assert.deepStrictEqual(
					Arr.map(s.queryInfo, (query) => query.args),
					[{ orgId: "org_1" }],
				)
				s.loaded("channel", channel)
			}),
		))

	it("sends one invite at a time, then shows where it went", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(SupportChannelDialogNoDeps, opened)
				s.loaded("channel", channel)
				s.send(SupportChannelMessage.ClickedInvite()).expectExact(InviteToSupportChannel)
				assert.isTrue(s.model.isInviting)
				// A second click while the invite runs starts nothing.
				s.keepPending(InviteToSupportChannel)
					.send(SupportChannelMessage.ClickedInvite())
					.expectExact(InviteToSupportChannel)
				const sent = { ...channel, invited_email: "jane@acme.com" }
				s.resolve(InviteToSupportChannel, SupportChannelMessage.SucceededInvite({ channel: sent }))
				assert.isFalse(s.model.isInviting)
				assert.deepStrictEqual(s.model.invited, sent)
			}),
		))

	it("a failed invite keeps the offer with its error, and closing forgets the outcome", () =>
		story(
			Effect.gen(function* () {
				const s = yield* Story.make(SupportChannelDialogNoDeps, opened)
				s.loaded("channel", channel)
				const failure = toLoadFailure(new Error("refused"))
				s.send(SupportChannelMessage.ClickedInvite()).resolve(
					InviteToSupportChannel,
					SupportChannelMessage.FailedInvite({ failure }),
				)
				assert.deepStrictEqual(s.model.inviteError, failure)
				s.send(SupportChannelMessage.RequestedClose()).emitted(SupportChannelEvents.Closed())
				assert.strictEqual(s.model.inviteError, null)
				assert.strictEqual(s.model.invited, null)
			}),
		))
})
