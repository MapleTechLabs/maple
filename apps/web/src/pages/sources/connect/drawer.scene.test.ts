import { Story } from "effect/ui/testing"
import * as Policy from "@maple/domain/policy"

import { Array as Arr, Effect } from "effect"
import { describe, expect, it } from "vitest"

import { CompleteOAuthReturn } from "../../integrations/detail/detail-commands"

import { ConnectFlowHost, ConnectFlowHostEvents } from "./ConnectFlowHost"
import { createdSource } from "./connect-states"
import { button, givenPage, link, run, step, text } from "./connect-scene"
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
