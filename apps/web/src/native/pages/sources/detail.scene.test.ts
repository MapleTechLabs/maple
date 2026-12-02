// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The source page: what it reads, its header's writes, deleting, and what a Connection write does.
import { Component } from "@effect/ui"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option } from "effect"
import { describe, expect, it } from "vitest"
import { sourceHref } from "../../../page/sources/kit/shared"
import { Navigate, ShowToast } from "../../app-requests"
import { awsStatus, RECEIVING } from "../integrations/providers/aws-states"
import { ConnectionEvent } from "./detail/connection-events"
import {
	DeleteSource,
	PauseSource,
	ReadDetailClock,
	RetrySource,
	RollSourceToken,
	SourceDetailMessage as Msg,
} from "./detail/messages"
import { breadcrumbsOf } from "./detail/SourceDetailPage"
import { AWS, CLOUDFLARE, DEFAULT_SOURCE, GITHUB, RULED } from "./detail-fixture-data"
import { detailFixtureProps } from "./detail-fixtures"
import { argsOf, button, givenDetail, run, storyDetail, text } from "./detail-scene"

const FAILURE = toLoadFailure(new Error("The API is down"))
const usageArgs = (queryInfo: ReadonlyArray<{ readonly name: string; readonly args?: unknown }>) =>
	Option.getOrUndefined(Arr.findFirst(queryInfo, (entry) => entry.name === "usage"))?.args

describe("source detail", () => {
	it("an id that does not decode is not found, without reading the list", async () => {
		const props = detailFixtureProps("org_scene", { source: null })
		expect(Arr.map(breadcrumbsOf(props, null), (crumb) => crumb.label)).toEqual(["Sources", "Not found"])
		expect(
			Arr.map(
				breadcrumbsOf(detailFixtureProps("org_scene", { source: RULED }), RULED.name),
				(c) => c.label,
			),
		).toEqual(["Sources", "Checkout API"])
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenDetail({ source: null, list: null })
					s.expect(text("Source not found")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the overview reads the source's usage; another tab does not", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenDetail({ source: RULED })
					expect(usageArgs(s.queryInfo)).toEqual({ orgId: "org_scene", id: RULED.id })
					const setup = yield* givenDetail({ source: RULED, tab: "setup" })
					expect(usageArgs(setup.queryInfo)).toBeUndefined()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the default source has no token actions", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenDetail({ source: DEFAULT_SOURCE })
					s.expect(button(/Roll token/)).toBeAbsent()
					s.expect(button(/Pause/)).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a pause pick pauses for that long and toasts; a failure toasts its error", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyDetail({ source: RULED })
					s.send(Msg.PickedPause({ hours: 24 })).expectExact(PauseSource)
					expect(argsOf(s)).toEqual([{ id: RULED.id, hours: 24 }])
					expect(s.model.busy).toBe("pause")
					// A second write waits for the first.
					s.keepPending(PauseSource)
					s.send(Msg.ClickedResume())
					expect(s.pending).toHaveLength(1)
					s.resolve(PauseSource, Msg.CompletedPause({ failure: null })).expectExact(
						ShowToast.make({
							type: "success",
							title: "Source paused. Takes effect within a minute.",
							description: "",
						}),
					)
					expect(s.model.busy).toBeNull()
					s.resolve(ShowToast, Component.noop)
					s.send(Msg.PickedPause({ hours: null })).expectExact(PauseSource)
					s.resolve(PauseSource, Msg.CompletedPause({ failure: FAILURE })).expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't pause source",
							description: FAILURE.message,
						}),
					)
					s.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a confirmed roll keeps its dialog through Cancel, then shows the new token", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyDetail({ source: RULED, tab: "setup" })
					s.send(Msg.ClickedRollToken())
					expect(s.model.rollOpen).toBe(true)
					s.send(Msg.ConfirmedRoll()).expectExact(RollSourceToken)
					s.keepPending(RollSourceToken)
					s.send(Msg.ClosedRollDialog())
					expect(s.model.rollOpen).toBe(true)
					s.resolve(
						RollSourceToken,
						Msg.CompletedRoll({
							rolled: { id: RULED.id, secret: "maple_src_new" },
							failure: null,
						}),
					)
					expect(s.model.rollOpen).toBe(false)
					expect(s.model.revealed).toEqual({ sourceId: RULED.id, secret: "maple_src_new" })
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a deleted source leaves for the list with a toast; a failure stays and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyDetail({ source: RULED, tab: "settings" })
					s.send(Msg.ClickedDelete())
					expect(s.model.deleteOpen).toBe(true)
					s.send(Msg.ConfirmedDelete()).expectExact(DeleteSource)
					s.resolve(DeleteSource, Msg.CompletedDelete({ failure: FAILURE })).expectExact(ShowToast)
					expect(s.model.deleteOpen).toBe(true)
					s.resolve(ShowToast, Component.noop)
					s.send(Msg.ConfirmedDelete()).expectExact(DeleteSource)
					s.resolve(DeleteSource, Msg.CompletedDelete({ failure: null })).expectExact(
						Navigate.make({
							url: "/sources",
							isReplace: false,
							toast: { type: "success", title: "Source deleted", description: "" },
						}),
					)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an integration's delete lists what it disconnects and offers a pause instead", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenDetail({ source: CLOUDFLARE, model: { deleteOpen: true } })
					s.expect(text("Maple revokes its read-only Cloudflare token")).toExist()
					s.expect(button("Pause instead")).toExist()
					const paused = yield* givenDetail({ source: GITHUB, model: { deleteOpen: true } })
					paused
						.expect(text("Uninstall the GitHub App on GitHub to revoke its access there"))
						.toExist()
					paused.expect(button("Pause instead")).toBeAbsent()
					const story = yield* storyDetail({ source: CLOUDFLARE, model: { deleteOpen: true } })
					story.send(Msg.ClickedPauseUntilResumed()).expectExact(PauseSource)
					expect(argsOf(story)).toEqual([{ id: CLOUDFLARE.id, hours: null }])
					expect(story.model.deleteOpen).toBe(false)
					story.resolve(PauseSource, Msg.CompletedPause({ failure: null })).expectExact(ShowToast)
					story.resolve(ShowToast, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an AWS source's Delete opens its connection's removal over the Connection tab", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyDetail({ source: AWS })
					s.send(Msg.ClickedDelete()).expectExact(
						ShowToast.make({
							type: "error",
							title: "Couldn't load the AWS connection",
							description: "Try again in a moment.",
						}),
					)
					s.resolve(ShowToast, Component.noop)
					s.loaded("aws", awsStatus([RECEIVING]))
					s.send(Msg.ClickedDelete()).expectExact(
						Navigate.make({ url: sourceHref(AWS, "connection"), isReplace: false }),
					)
					expect(s.model.removing).toBe(true)
					s.resolve(Navigate, Component.noop)
					s.send(Msg.GotConnectionEvent({ event: ConnectionEvent.OpenedRemoval() }))
					expect(s.model.removing).toBe(false)
					// A connection already gone deletes the source through the generic dialog.
					s.loaded("aws", awsStatus([]))
					s.send(Msg.ClickedDelete())
					expect(s.model.deleteOpen).toBe(true)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a Connection write re-reads the source; a removal leaves where the page says", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyDetail({ source: CLOUDFLARE, tab: "connection" })
					s.send(Msg.GotConnectionEvent({ event: ConnectionEvent.Wrote() }))
					expect(Arr.map(s.pending, (entry) => entry.command.name)).toEqual(
						expect.arrayContaining(["sources/ReadDetailClock", "sources/RetryDetail"]),
					)
					s.resolve(RetrySource, Component.noop)
					s.resolve(ReadDetailClock, Msg.ReadClock({ nowMs: 1 }))
					s.send(
						Msg.GotConnectionEvent({
							event: ConnectionEvent.Gone({ url: "/sources", toast: null }),
						}),
					)
					expect(argsOf(s)).toEqual(expect.arrayContaining([{ url: "/sources", isReplace: true }]))
					s.resolve(Navigate, Component.noop)
					s.resolve(RetrySource, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
