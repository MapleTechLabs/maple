// `/sources/new` (Effect UI): the picker, a push source's form, create and first-data poll, and an
// integration's steps around the flow host's reports. Ported from `page/sources/new/new.scene.test.ts`.
import { Component } from "effect/ui"
import { HtmlLocator } from "effect/ui/html/testing"
import * as Policy from "@maple/domain/policy"

import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate } from "../../../app-requests"
import { RetrySources } from "../list-messages"
import { ConnectFlowHost, ConnectFlowHostEvents } from "./ConnectFlowHost"
import { createdSource } from "./connect-states"
import { button, givenPage, link, run, step, storyPage, text } from "./connect-scene"
import type { FlowSpec } from "./flow"
import { ConnectMessage as Msg, CreateSource, ScrollFlowToTop } from "./messages"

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
})
