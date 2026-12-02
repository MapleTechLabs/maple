import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr } from "effect"
import { describe, expect, test } from "vitest"
import type { OAuthReturnOutcome } from "../../../../page/integrations/oauth-return"
import * as Flow from "./connect-flow"

const started = (integration: "linear" | "cloudflare" | "planetscale" | "github" = "linear") =>
	Flow.clickedConnect(Flow.initDetail(), integration, true).state

const outcome = (fields: Partial<OAuthReturnOutcome>): OAuthReturnOutcome => ({
	provider: "linear",
	connector: null,
	status: "success",
	message: "",
	chat: null,
	isHandedOff: false,
	...fields,
})

describe("connect flow", () => {
	test("Connect starts an attempt for the page's OAuth provider, once at a time", () => {
		const first = Flow.clickedConnect(Flow.initDetail(), "linear", true)
		expect(first.state.connect).toMatchObject({
			attempts: 1,
			isStarting: true,
			active: { provider: "linear", attempt: 1 },
		})
		expect(Flow.clickedConnect(first.state, "linear", true).state).toBe(first.state)
	})

	test("a provider without OAuth, or a member on Linear or Google, starts nothing", () => {
		expect(Flow.clickedConnect(Flow.initDetail(), "railway", true).state.connect.active).toBeNull()
		expect(Flow.clickedConnect(Flow.initDetail(), "linear", false).state.connect.active).toBeNull()
		expect(
			Flow.clickedConnect(Flow.initDetail(), "google-search-console", false).state.connect.active,
		).toBeNull()
		// Cloudflare's start is not gated on the server.
		expect(
			Flow.clickedConnect(Flow.initDetail(), "cloudflare", false).state.connect.active,
		).not.toBeNull()
	})

	test("the popup out re-reads the status; PlanetScale's inventory too", () => {
		expect(Flow.succeededStart(started(), 1)).toMatchObject({
			state: { connect: { isStarting: false } },
			effects: [{ _tag: "Refresh", names: ["linear"] }],
		})
		expect(Flow.succeededStart(started("planetscale"), 1).effects).toEqual([
			{ _tag: "Refresh", names: ["planetscale", "planetscaleDatabases"] },
		])
	})

	test("an older attempt's answers are ignored", () => {
		const state = started()
		expect(Flow.succeededStart(state, 7)).toEqual({ state, effects: [] })
		expect(Flow.closedPopup(state, 7)).toEqual({ state, effects: [] })
		expect(Flow.polled(state, 7)).toEqual({ state, effects: [] })
	})

	test("a failed start ends the attempt and toasts why", () => {
		const step = Flow.failedStart(started(), 1, "Couldn't start Linear connect flow", "Quota")
		expect(step.state.connect.active).toBeNull()
		expect(step.effects).toEqual([
			{
				_tag: "Toast",
				type: "error",
				title: "Couldn't start Linear connect flow",
				description: "Quota",
			},
		])
	})

	test("a blocked popup says how to allow it and re-reads the status", () => {
		const step = Flow.blockedPopup(started(), 1)
		expect(step.state.connect).toMatchObject({ active: null, isStarting: false })
		expect(step.effects).toEqual([
			{
				_tag: "Toast",
				type: "error",
				title: "Your browser blocked the Linear window",
				description: "Allow pop-ups for this site, then try connecting again.",
			},
			{ _tag: "Refresh", names: ["linear"] },
		])
	})

	test("a closed popup ends the attempt; a provider with a grace keeps polling until it ends", () => {
		expect(Flow.closedPopup(started(), 1).state.connect.active).toBeNull()
		const closed = Flow.closedPopup(started("cloudflare"), 1)
		expect(closed.state.connect).toMatchObject({ isClosed: true, active: { provider: "cloudflare" } })
		expect(Flow.polled(closed.state, 1).effects).toEqual([{ _tag: "Refresh", names: ["cloudflare"] }])
		expect(Flow.endedGrace(closed.state, 1).state.connect).toMatchObject({
			active: null,
			isClosed: false,
		})
	})

	test("a successful callback tracks, toasts, re-reads and tells the provider's card", () => {
		const step = Flow.receivedCallback(started(), "linear", "success", null)
		expect(step.effects).toEqual([
			{ _tag: "Track", event: "integration_connected", provider: "linear" },
			{ _tag: "Toast", type: "success", title: "Linear connected", description: "" },
			{ _tag: "Refresh", names: ["linear"] },
		])
		expect(step.state.connected).toEqual({ linear: 1 })
	})

	test("a refused callback toasts its message; GitHub's ends the attempt, Cloudflare's re-reads", () => {
		expect(Flow.receivedCallback(started(), "linear", "error", "Denied").effects).toEqual([
			{ _tag: "Toast", type: "error", title: "Denied", description: "" },
		])
		expect(
			Flow.receivedCallback(started("github"), "github", "error", null).state.connect.active,
		).toBeNull()
		expect(Flow.receivedCallback(started("cloudflare"), "cloudflare", "error", null).effects).toEqual([
			{ _tag: "Toast", type: "error", title: "Cloudflare connection failed", description: "" },
			{ _tag: "Refresh", names: ["cloudflare"] },
		])
	})
})

describe("a return relayed by a tab whose popup lost its opener", () => {
	test("a connected Linear re-reads its status and ends the attempt", () => {
		const step = Flow.receivedRelay(started(), "linear", "success", "")
		expect(step.state.connect.active).toBeNull()
		expect(step.effects).toContainEqual({ _tag: "Refresh", names: ["linear"] })
		expect(step.state.connected).toEqual({ linear: 1 })
	})

	test("the relaying tab tracked the connection, so this one does not", () => {
		const step = Flow.receivedRelay(started(), "linear", "success", "")
		expect(Arr.some(step.effects, (effect) => effect._tag === "Track")).toBe(false)
	})

	test("a relayed refusal toasts and re-reads", () => {
		expect(Flow.receivedRelay(Flow.initDetail(), "supabase", "error", "").effects).toEqual([
			{ _tag: "Toast", type: "error", title: "Supabase connection failed", description: "" },
			{ _tag: "Refresh", names: ["supabase"] },
		])
	})
})

describe("a provider return finished by the dashboard", () => {
	test("a URL with no return changes nothing", () => {
		expect(Flow.completedOAuthReturn(Flow.initDetail(), null).effects).toEqual([])
	})

	test("a chat install re-reads the connectors and reports through the chat search params", () => {
		const step = Flow.completedOAuthReturn(
			Flow.initDetail(),
			outcome({
				provider: null,
				connector: "slack",
				chat: { kind: "workspace", name: "Acme", reason: null },
			}),
		)
		expect(step.effects).toEqual([
			{ _tag: "Refresh", names: ["chat"] },
			{
				_tag: "Navigate",
				url: "/integrations?integration=chat-slack&chat=connected&chat_workspace=Acme",
				isReplace: true,
			},
		])
	})

	test("a popup whose opener took a success leaves the reaction to the opener", () => {
		expect(Flow.completedOAuthReturn(Flow.initDetail(), outcome({ isHandedOff: true })).effects).toEqual(
			[],
		)
	})

	test("a refusal with no opener to tell is shown here", () => {
		expect(
			Flow.completedOAuthReturn(Flow.initDetail(), outcome({ status: "error", message: "Denied" }))
				.effects,
		).toEqual([{ _tag: "Toast", type: "error", title: "Denied", description: "" }])
	})
})

describe("disconnect", () => {
	test("the dialog stays open while pending, then closes, toasts, tracks and re-reads", () => {
		const open = Flow.clickedDisconnect(Flow.initDetail()).state
		const pending = Flow.confirmedDisconnect(open, "linear")
		expect(pending.effects).toEqual([{ _tag: "Disconnect", integration: "linear" }])
		expect(Flow.closedDisconnect(pending.state).state.disconnect).toEqual({ open: true, isPending: true })
		expect(Flow.confirmedDisconnect(pending.state, "linear").effects).toEqual([])
		const done = Flow.completedDisconnect(pending.state, "linear", null)
		expect(done.state.disconnect).toEqual({ open: false, isPending: false })
		expect(done.effects).toEqual([
			{ _tag: "Toast", type: "success", title: "Linear disconnected", description: "" },
			{ _tag: "Track", event: "integration_disconnected", provider: "linear" },
			{ _tag: "Refresh", names: ["linear"] },
		])
	})

	test("a failed disconnect closes with the error and re-reads nothing", () => {
		const done = Flow.completedDisconnect(Flow.initDetail(), "linear", toLoadFailure(new Error("down")))
		expect(done.effects).toHaveLength(1)
		expect(done.effects[0]).toMatchObject({
			_tag: "Toast",
			type: "error",
			title: "Couldn't disconnect Linear",
		})
	})

	test("Vercel's drains left behind warn with what to do", () => {
		expect(
			Flow.completedDisconnect(Flow.initDetail(), "vercel-drains-left", null).effects[0],
		).toMatchObject({
			_tag: "Toast",
			type: "warning",
			title: "Remove the drains on Vercel",
		})
	})
})
