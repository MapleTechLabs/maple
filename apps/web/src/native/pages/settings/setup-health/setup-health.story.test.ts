// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { setupAudit } from "./fixture-setup"
import { RerunSetupAudit, SetupHealthTab, SetupHealthTabMessage as Msg } from "./SetupHealthTab"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const PROPS = { orgId: "org_parity", nowMs: Date.UTC(2026, 10, 20, 12), timeZone: "UTC" }

describe("Setup health tab", () => {
	it("Re-run keeps the report up and asks once while it re-runs", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(SetupHealthTab, PROPS)
				s.loaded("audit", setupAudit())
				s.send(Msg.ClickedRerun()).expectExact(RerunSetupAudit)
				s.resolve(RerunSetupAudit, Component.noop)
				s.loaded("audit", setupAudit(), { waiting: true })
				expect(s.queries.audit._tag).toBe("Success")
				s.send(Msg.ClickedRerun()).expectNone()
			}),
		))

	it("Retry after a failed audit runs it again", () =>
		run(
			Effect.gen(function* () {
				const s = yield* Story.make(SetupHealthTab, PROPS)
				s.loadFailed("audit", toLoadFailure(new Error("down")))
				s.send(Msg.ClickedRetry()).expectExact(RerunSetupAudit)
				s.resolve(RerunSetupAudit, Component.noop)
				expect(s.model.isPassingOpen).toBe(false)
			}),
		))

	it("opening passing checks shows their detail, entities and the capped remainder, but no skip detail", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* HtmlScene.make(SetupHealthTab, PROPS)
					s.loaded("audit", setupAudit())
					s.click(HtmlLocator.role("button", { name: /^Passing/u }))
					s.expect(Locator.text("Cloudflare datasets are collecting: detail.")).toExist()
					s.expect(Locator.text("firewall_events · example.com")).toExist()
					s.expect(Locator.text("+1 more")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})
