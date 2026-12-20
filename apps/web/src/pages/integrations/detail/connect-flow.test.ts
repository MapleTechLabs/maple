import { expect, test } from "vitest"
import type { OAuthReturnOutcome } from "../model/oauth-return"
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

test("connect flow", () => {
	// Connect starts an attempt for the page's OAuth provider, once at a time
	const first = Flow.clickedConnect(Flow.initDetail(), "linear", true)
	expect.soft(first.state.connect).toMatchObject({
		attempts: 1,
		isStarting: true,
		active: { provider: "linear", attempt: 1 },
	})
	expect.soft(Flow.clickedConnect(first.state, "linear", true).state).toBe(first.state)

	// a provider without OAuth, or a member on Linear or Google, starts nothing
	expect.soft(Flow.clickedConnect(Flow.initDetail(), "railway", true).state.connect.active).toBeNull()
	expect.soft(Flow.clickedConnect(Flow.initDetail(), "linear", false).state.connect.active).toBeNull()
	expect
		.soft(Flow.clickedConnect(Flow.initDetail(), "google-search-console", false).state.connect.active)
		.toBeNull()
	// Cloudflare's start is not gated on the server.
	expect
		.soft(Flow.clickedConnect(Flow.initDetail(), "cloudflare", false).state.connect.active)
		.not.toBeNull()

	// a closed popup ends the attempt; a provider with a grace keeps polling until it ends
	expect.soft(Flow.closedPopup(started(), 1).state.connect.active).toBeNull()
	const closed = Flow.closedPopup(started("cloudflare"), 1)
	expect.soft(closed.state.connect).toMatchObject({ isClosed: true, active: { provider: "cloudflare" } })
	expect.soft(Flow.polled(closed.state, 1).effects).toEqual([{ _tag: "Refresh", names: ["cloudflare"] }])
	expect.soft(Flow.endedGrace(closed.state, 1).state.connect).toMatchObject({
		active: null,
		isClosed: false,
	})

	// a refused callback toasts its message; GitHub's ends the attempt, Cloudflare's re-reads
	expect
		.soft(Flow.receivedCallback(started(), "linear", "error", "Denied").effects)
		.toEqual([{ _tag: "Toast", type: "error", title: "Denied", description: "" }])
	expect
		.soft(Flow.receivedCallback(started("github"), "github", "error", null).state.connect.active)
		.toBeNull()
	expect.soft(Flow.receivedCallback(started("cloudflare"), "cloudflare", "error", null).effects).toEqual([
		{ _tag: "Toast", type: "error", title: "Cloudflare connection failed", description: "" },
		{ _tag: "Refresh", names: ["cloudflare"] },
	])
})

test("a provider return finished by the dashboard", () => {
	// a URL with no return changes nothing
	expect.soft(Flow.completedOAuthReturn(Flow.initDetail(), null).effects).toEqual([])

	// a chat install re-reads the connectors and reports through the chat search params
	const step = Flow.completedOAuthReturn(
		Flow.initDetail(),
		outcome({
			provider: null,
			connector: "slack",
			chat: { kind: "workspace", name: "Acme", reason: null },
		}),
	)
	expect.soft(step.effects).toEqual([
		{ _tag: "Refresh", names: ["chat"] },
		{
			_tag: "Navigate",
			url: "/integrations?integration=chat-slack&chat=connected&chat_workspace=Acme",
			isReplace: true,
		},
	])

	// a popup whose opener took a success leaves the reaction to the opener
	expect
		.soft(Flow.completedOAuthReturn(Flow.initDetail(), outcome({ isHandedOff: true })).effects)
		.toEqual([])
})
