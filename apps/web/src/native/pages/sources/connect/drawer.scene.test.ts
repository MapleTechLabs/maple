// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/sources/new` in onboarding's drawer (`host: "drawer"`), ported from the Foldkit scene test
// `page/onboarding/quick-start-drawer`: the flow's side of it (its reads, the push form, a create, its
// token, Done, a failed create, an OAuth return). What quick start does with its events is
// `onboarding/quick-start/quick-start-drawer.scene.test.ts`.
import { Component } from "@effect/ui"
import { Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { ShowToast } from "../../../app-requests"
import { CompleteOAuthReturn } from "../../integrations/detail/detail-commands"
import { RetrySources } from "../list-messages"
import { ConnectFlowHost, ConnectFlowHostEvents } from "./ConnectFlowHost"
import { createdSource } from "./connect-states"
import { button, givenPage, link, run, step, storyPage, text } from "./connect-scene"
import { ConnectEvents } from "./def"
import type { FlowSpec } from "./flow"
import { ConnectMessage as Msg, CreateSource, ScrollFlowToTop } from "./messages"

const created = () => {
	const { secret, ...source } = createdSource(false)
	return { source, secret }
}

const spec = (fields: Partial<FlowSpec> = {}): FlowSpec => ({
	stages: ["connect", "choose", "live"],
	connected: null,
	chosen: null,
	live: "pending",
	hint: { connect: "Connect to continue.", choose: "Choose to continue.", live: "Saved." },
	...fields,
})

const activeQueries = (s: Readonly<{ queryInfo: ReadonlyArray<{ name: string; args: unknown }> }>) =>
	Arr.map(
		Arr.filter(s.queryInfo, (entry) => entry.args !== undefined),
		(entry) => entry.name,
	)

describe("/sources/new in onboarding's drawer", () => {
	it("an integration's flow reads its status and the list, and its title names the sheet", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ host: "drawer", integration: "railway", list: [] })
					// The flow reads what it would on `/sources/new`, but not the session's grants.
					expect(activeQueries(s)).toEqual(expect.arrayContaining(["list"]))
					expect(activeQueries(s)).not.toContain("grants")
					s.childEmit(
						ConnectFlowHost,
						"connect-flow-railway",
						ConnectFlowHostEvents.Reported({ spec: spec() }),
					)
					s.expect(text("Connect Railway")).toHaveAttribute("id", "onboarding-connect-drawer-title")
					s.expect(step("Connect", true)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Kubernetes and Docker open the push flow: name the source, then its token", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ host: "drawer", platform: "kubernetes", list: [] })
					s.expect(text("Connect Kubernetes")).toExist()
					s.expect(text("Name the source")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Back on the first step leaves the flow for its host", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyPage({ host: "drawer", integration: "railway", list: [] })
					s.send(Msg.ReportedFlow({ spec: spec() }))
						.send(Msg.ClickedStepBack())
						.emitted(ConnectEvents.Exited())
					expect(s.pending).toHaveLength(0)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a made source shows its token with Done in place of links away; Done leaves the flow", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ host: "drawer", platform: "kubernetes", list: [] })
					s.click(button("Create source")).expectExact(CreateSource)
					s.resolve(CreateSource, Msg.CompletedCreate({ created: created(), failure: null }))
						.emitted(ConnectEvents.Created())
						.expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.keepPending("created")
					s.expect(text("Token")).toExist()
					s.expect(link("Open source")).toBeAbsent()
					s.click(button("Done")).emitted(ConnectEvents.Exited())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed create toasts, and the flow stays", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyPage({ host: "drawer", platform: "docker", list: [] })
					s.send(Msg.SubmittedForm()).expectExact(CreateSource)
					const failure = toLoadFailure(new Error("quota"))
					s.resolve(CreateSource, Msg.CompletedCreate({ created: null, failure })).expectExact(
						ShowToast,
					)
					expect(s.pending[0]?.command.args).toMatchObject({
						type: "error",
						title: "Couldn't create source",
					})
					s.resolve(ShowToast, Component.noop).check((current) =>
						expect(current.emitted).toEqual([]),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an integration connected in the flow tells its host, once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyPage({ host: "drawer", integration: "railway", list: [] })
					s.send(Msg.ReportedFlow({ spec: spec() }))
					s.send(Msg.ReportedFlow({ spec: spec({ connected: "acme" }) }))
						.emitted(ConnectEvents.Connected())
						.expectExact(RetrySources)
					s.resolve(RetrySources, Component.noop)
					s.send(Msg.ReportedFlow({ spec: spec({ connected: "acme", chosen: "all" }) })).check(
						(current) => expect(current.emitted).toEqual([]),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the flow finishes a provider's OAuth return as it enters", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(ConnectFlowHost, {
						integration: "cloudflare",
						orgId: "org_scene",
						timeZone: "UTC",
						nowMs: 0,
						grants: Policy.allPermissions,
						stage: "connect",
						hasAddedTarget: false,
					})
					s.expectHas(CompleteOAuthReturn).keepPending("clock")
					s.resolve(CompleteOAuthReturn, null)
				}),
			),
		).resolves.toBeUndefined()
	})
})
