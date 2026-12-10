// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// `/sources/new` (Effect UI): the picker, a push source's form, create and first-data poll, and an
// integration's steps around the flow host's reports. Ported from `page/sources/new/new.scene.test.ts`.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { RetrySources } from "../list-messages"
import { ConnectFlowHost, ConnectFlowHostEvents } from "./ConnectFlowHost"
import { CONNECT_SOURCES, createdSource } from "./connect-states"
import { button, givenPage, link, run, step, storyPage, text } from "./connect-scene"
import type { FlowSpec } from "./flow"
import { ConnectMessage as Msg, CreateSource, PollCreatedSource, ScrollFlowToTop } from "./messages"

const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (pending) => pending.command.args)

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

/** The Cloudflare source a connect leaves behind. */
const CLOUDFLARE_SOURCE = Arr.filter(CONNECT_SOURCES, (source) => source.name === "Cloudflare: acme")

const reported = (fields: Partial<FlowSpec>) => ConnectFlowHostEvents.Reported({ spec: spec(fields) })

const created = () => {
	const { secret, ...source } = createdSource(false)
	return { source, secret }
}

describe("connect a source", () => {
	it("a member without sources:manage is told who can connect, not shown the picker", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({
						platform: "nodejs",
						grants: Policy.grantsOf(["org:member"]),
					})
					s.expect(text("Your role can't connect sources")).toExist()
					s.expect(link("View sources")).toHaveAttribute("href", "/sources")
					s.expect(HtmlLocator.role("textbox")).toBeAbsent()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the picker reads the integration statuses; a push card sets the platform, an integration card its step", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyPage()
					const names = activeQueries(s)
					expect(names).toEqual(expect.arrayContaining(["cloudflare", "scrapeTargets"]))
					expect(names).not.toContain("list")
					s.send(Msg.ClickedPushPlatform({ platform: "nodejs" })).expectExact(Navigate)
					expect(argsOf(s)).toEqual([{ url: "/sources/new?platform=nodejs", isReplace: false }])
					s.resolve(Navigate, Component.noop)
					s.send(Msg.ClickedIntegration({ integration: "warpstream" })).expectExact(Navigate)
					expect(argsOf(s)).toEqual([
						{ url: "/sources/new?integration=warpstream", isReplace: false },
					])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the picker reads the data sources only for an org in the dataSources rollout", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const off = yield* storyPage({ grants: Policy.allPermissions, hasDataSources: false })
					expect(activeQueries(off)).toContain("dataSourcesFlag")
					expect(activeQueries(off)).not.toContain("dataSources")
					const on = yield* storyPage({ grants: Policy.allPermissions, hasDataSources: true })
					expect(activeQueries(on)).toContain("dataSources")
					on.keepPending("dataSources")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the picker groups sources by what they are; search narrows it and an empty result clears", async () => {
		const search = HtmlLocator.role("textbox", { name: "Search sources" })
		const heading = (name: string) => HtmlLocator.role("heading", { name })
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage()
					s.expect(heading("Your code")).toExist()
					s.expect(heading("Infrastructure")).toExist()
					s.expect(heading("Cloud and platforms")).toExist()
					s.expect(heading("AI")).toExist()
					// A language is its mark and name; everything else says what it collects.
					s.expect(button("Node.js")).toExist()
					s.expect(text("Scrape a metrics endpoint")).toExist()
					// The description is searched too, and groups with no match go.
					s.type(search, "Metrics")
					s.expect(text("Scrape a metrics endpoint")).toExist()
					s.expect(button("Node.js")).toBeAbsent()
					s.expect(heading("Your code")).toBeAbsent()
					s.expect(heading("AI")).toBeAbsent()
					s.type(search, "no such source")
					s.expect(heading("Infrastructure")).toBeAbsent()
					// Clearing the box brings every group back.
					s.type(search, "")
					s.expect(button("Node.js")).toExist()
					s.expect(heading("AI")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("the form prefills the platform label and reads the list; Back leaves for the picker", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ platform: "nodejs", list: [] })
					expect(activeQueries(s)).toContain("list")
					s.expect(HtmlLocator.role("textbox", { name: "Name" })).toHaveValue("Node.js")
					s.expect(step("Name", true)).toExist()
					// The snippet is on the page before Create, waiting for its token.
					s.expect(text("Send data from Node.js")).toExist()
					s.expect(text("Create the source to put its token in the snippet.")).toExist()
					s.click(button("Advanced"))
					s.expect(text("Resource attributes")).toExist()
					s.click(button("Back")).expectExact(Navigate)
					expect(argsOf(s)).toEqual([{ url: "/sources/new", isReplace: false }])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a browser source says its token is public", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ platform: "browser", list: [] })
					s.expect(text("Public token")).toExist()
					s.expect(button("Create source")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an empty name disables Create", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ platform: "nodejs", list: [] })
					s.type(HtmlLocator.role("textbox", { name: "Name" }), "  ")
					s.expect(button("Create source")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a blank name sends nothing; a failed create toasts and re-enables Create", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyPage({ platform: "nodejs", list: [] })
					s.send(Msg.ChangedName({ value: "  " }))
					s.send(Msg.SubmittedForm())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.ChangedName({ value: "Node.js" }))
					s.send(Msg.SubmittedForm()).expectExact(CreateSource)
					expect(s.model.isSaving).toBe(true)
					const failure = toLoadFailure(new Error("no"))
					s.resolve(CreateSource, Msg.CompletedCreate({ created: null, failure })).expectExact(
						ShowToast,
					)
					expect(argsOf(s)).toEqual([
						{ type: "error", title: "Couldn't create source", description: failure.message },
					])
					s.resolve(ShowToast, Component.noop)
					expect(s.model.isSaving).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a create fills the token in on the same page and polls until data arrives", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ platform: "nodejs", list: [] })
					s.click(button("Create source")).expectExact(CreateSource)
					s.resolve(
						CreateSource,
						Msg.CompletedCreate({ created: created(), failure: null }),
					).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					expect(activeQueries(s)).toContain("created")
					s.keepPending("created")
					s.expect(step("Send data", true)).toExist()
					// The default name is the platform's label, so the trail does not say it twice.
					s.expect(step("Name (done)")).toExist()
					s.expect(HtmlLocator.role("textbox", { name: "Name" })).toBeDisabled()
					s.expect(button("Create source")).toBeAbsent()
					s.expect(text("Token")).toExist()
					s.expect(text("Waiting for first data. Checked every 5 seconds.")).toExist()
					// One way on, usable before the first data arrives.
					s.expect(link("Open source")).toExist()
					s.expect(link("Skip for now")).toBeAbsent()
					const { secret: _secret, ...receiving } = createdSource(true)
					s.loaded("created", receiving)
					s.expect(step("Receiving data (done)")).toExist()
					s.expect(text("Receiving data.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("after a create, a second submit sends nothing and each poll tick reads the source again", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyPage({ platform: "nodejs", list: [] })
					s.send(Msg.SubmittedForm()).expectExact(CreateSource)
					s.resolve(
						CreateSource,
						Msg.CompletedCreate({ created: created(), failure: null }),
					).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.keepPending("created")
					s.send(Msg.SubmittedForm())
					expect(s.pending).toHaveLength(0)
					s.send(Msg.TickedPoll()).expectExact(PollCreatedSource)
					s.resolve(PollCreatedSource, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an integration's step shows its flow; Continue waits for Connect's answer, Back leaves", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ integration: "cloudflare", list: [] })
					s.childEmit(ConnectFlowHost, "connect-flow-cloudflare", reported({}))
					s.expect(step("Connect", true)).toExist()
					s.expect(button("Continue")).toBeDisabled()
					s.click(button("Back")).expectExact(Navigate)
					expect(argsOf(s)).toEqual([{ url: "/sources/new", isReplace: false }])
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an unknown integration id falls back to the picker", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ integration: "slack" as "cloudflare" })
					s.expect(step("Source", true)).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("once connected, the list is read again and the steps move on to Go live and back", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ integration: "cloudflare", list: [] })
					s.childEmit(ConnectFlowHost, "connect-flow-cloudflare", reported({}))
					s.childEmit(
						ConnectFlowHost,
						"connect-flow-cloudflare",
						reported({ connected: "Acme" }),
					).expectExact(RetrySources)
					s.resolve(RetrySources, Component.noop)
					s.loaded("list", CLOUDFLARE_SOURCE)
					s.click(button("Continue")).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.expect(step("Choose data", true)).toExist()
					s.childEmit(
						ConnectFlowHost,
						"connect-flow-cloudflare",
						reported({ connected: "Acme", chosen: "2 zones" }),
					)
					s.click(button("Continue")).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.expect(step("Acme (done)")).toExist()
					s.expect(link("Open source")).toExist()
					s.click(button("Back")).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.click(button("Back")).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.expect(step("Connect", true)).toExist()
					s.expect(button("Continue")).toBeDisabled(false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Go live says what is left when nothing arrives, and Live once it does", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ integration: "aws", list: [] })
					const live = { connected: "Role in 123456789012", chosen: "1 region, 1 service" }
					s.childEmit(ConnectFlowHost, "connect-flow-aws", reported(live)).expectExact(RetrySources)
					s.resolve(RetrySources, Component.noop)
					s.click(button("Continue")).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.click(button("Continue")).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.childEmit(ConnectFlowHost, "connect-flow-aws", reported({ ...live, live: "attention" }))
					s.expect(step("Go live: needs attention", true)).toExist()
					s.childEmit(ConnectFlowHost, "connect-flow-aws", reported({ ...live, live: "healthy" }))
					s.expect(step("Go live (done)")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("WarpStream counts only a target added in this visit", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyPage({ integration: "warpstream", list: [] })
					expect(s.model.hasAddedTarget).toBe(false)
					s.send(Msg.WroteSource({ added: false })).expectExact(RetrySources)
					s.resolve(RetrySources, Component.noop)
					expect(s.model.hasAddedTarget).toBe(false)
					s.send(Msg.WroteSource({ added: true })).expectExact(RetrySources)
					s.resolve(RetrySources, Component.noop)
					expect(s.model.hasAddedTarget).toBe(true)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("WarpStream finishes on the target it added, and links to the list", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* givenPage({ integration: "warpstream", list: [] })
					const done = { connected: "api.warpstream.com", chosen: "api.warpstream.com, every 15 s" }
					s.childEmit(ConnectFlowHost, "connect-flow-warpstream", reported(done)).expectExact(
						RetrySources,
					)
					s.resolve(RetrySources, Component.noop)
					s.click(button("Continue")).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.click(button("Continue")).expectExact(ScrollFlowToTop)
					s.resolve(ScrollFlowToTop, Msg.Noop())
					s.expect(step("api.warpstream.com (done)")).toExist()
					s.expect(link("View sources")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a write on another integration's step re-reads the list but does not finish WarpStream", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* storyPage({ integration: "prometheus", list: [] })
					s.send(Msg.WroteSource({ added: true })).expectExact(RetrySources)
					s.resolve(RetrySources, Component.noop)
					expect(s.model.hasAddedTarget).toBe(false)
				}),
			),
		).resolves.toBeUndefined()
	})
})
