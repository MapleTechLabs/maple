// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Connect panel's behaviour, ported from `shell/connect-panel.scene.test.ts`: the reads an opening
// sends, the live pill, the member and no-keys cases, the 15 s poll and the MCP card. The Foldkit test's
// cross-opening cases (late keys, a mint or overview answer from an earlier opening, another org's answer)
// are structural here: the body is mounted per opening and keyed by org, so those answers have no instance.
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator } from "@effect/ui/testing"
import { Effect, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { labHandoff } from "../../lab/onboarding-agent-fixture"
import { cursorInstallUrl, vscodeInstallUrl } from "../../page/kit/mcp-client-config"
import { agentSetupPrompt } from "../../page/kit/onboard-skill"
import { apiPublicUrl } from "../../platform/api-base-url"
import { ingestUrl } from "../../platform/ingest-url"
import { mcpUrl } from "../../platform/mcp-url"
import {
	AgentMessage,
	LoadAgentRun,
	MintHandoff,
	ResolveArm,
	TrackAgentEvent,
	WaitCopyStatus,
	WritePrompt,
} from "../pages/onboarding/quick-start/agent-messages"
import { AgentHandoff } from "../pages/onboarding/quick-start/AgentHandoff"
import {
	ConnectMessage,
	ConnectPanelBodyNoDeps,
	FetchConnectKeys,
	FetchConnectOverview,
	ResolveConnectWindow,
} from "./ConnectPanel"

const scene = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))

const PROPS = { orgId: "org_a", pinnedNamespace: "prod" }
const WINDOW = { startTime: "2026-10-19 10:00:00", endTime: "2026-10-19 11:00:00" }
const LATER = { startTime: "2026-10-19 10:00:15", endTime: "2026-10-19 11:00:15" }
/** The poll's Subscription key, as the scene reports it. */
const POLL = 'connect-poll:"open"'
const PUBLIC_KEY = "maple_pk_0123456789abcdef"

const ready = (privateKey: string | null) =>
	ConnectMessage.LoadedKeys({ keys: { _tag: "Ready", publicKey: PUBLIC_KEY, privateKey } })

/** The panel just opened: its reads are out (the agent prompt is its own component, below). */
const opened = Effect.gen(function* () {
	const s = yield* HtmlScene.make(ConnectPanelBodyNoDeps, PROPS)
	s.expectHas(FetchConnectKeys.make()).expectHas(ResolveConnectWindow.make())
	return s
})

/** The panel's agent prompt: shown once per opening (tracked, its arm read), copying only. */
const shownPrompt = (publicKey: string) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(AgentHandoff, {
			surface: "connect_panel",
			publicKey,
			showsProgress: false,
		})
		s.expectHas(
			TrackAgentEvent.make({
				event: "onboarding_agent_prompt_shown",
				surface: "connect_panel",
				hasHandoffCode: null,
			}),
		)
			.resolve(ResolveArm, AgentMessage.ResolvedArm({ arm: "handoff" }))
			.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
			.resolve(LoadAgentRun, AgentMessage.SucceededLoadRun({ run: null }))
		return s
	})

describe("connect panel scene", () => {
	it("opening shows the endpoint, reads the keys and the last hour, then the live pill", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* opened
					s.expect(HtmlLocator.role("heading", { name: "Connect your app" }))
						.toExist()
						.expect(Locator.text("Waiting for telemetry"))
						.toExist()
						.resolve(FetchConnectKeys, ready("maple_sk_x"))
						.resolve(ResolveConnectWindow, ConnectMessage.ResolvedWindow({ window: WINDOW }))
						.expectExact(FetchConnectOverview.make({ window: WINDOW, pinnedNamespace: "prod" }))
						.resolve(
							FetchConnectOverview,
							ConnectMessage.SucceededLoadOverview({
								services: [
									{ serviceName: "demo-api", spanCount: 10 },
									// Onboarding's test trace is not a connected app either.
									{ serviceName: "maple-test", spanCount: 1 },
									{ serviceName: "checkout", spanCount: 120 },
								],
							}),
						)
						.expect(Locator.text("Connected · 1 service"))
						.toExist()
					expect(s.get(HtmlLocator.label("Ingest endpoint")).props?.value).toBe(ingestUrl)
					expect(s.get(HtmlLocator.label("Public key")).props?.value).toBe(
						"maple_pk_01234•••••••cdef",
					)
				}),
			),
		).resolves.toBeUndefined())

	it("Copy prompt mints a handoff and copies the prompt with its code, never the private key", () => {
		const handoff = labHandoff()
		const prompt = agentSetupPrompt(ingestUrl, PUBLIC_KEY, {
			code: handoff.handoff_code,
			apiUrl: apiPublicUrl,
		})
		expect(prompt).toContain("maple_ho_")
		expect(prompt).not.toContain("maple_sk_")
		return expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shownPrompt(PUBLIC_KEY)
					s.expect(Locator.text("Handoff code (single use, 1 hour): ••••••••••"))
						.toExist()
						.click(HtmlLocator.role("button", { name: "Copy prompt" }))
						.expectExact(MintHandoff.make({ publicKey: PUBLIC_KEY }))
						.resolve(
							MintHandoff,
							AgentMessage.SucceededMint({ handoff, clipboard: "not_attempted" }),
						)
						.expectHas(WritePrompt.make({ text: prompt, generation: 1 }))
						.expectHas(
							TrackAgentEvent.make({
								event: "onboarding_agent_prompt_copied",
								surface: "connect_panel",
								hasHandoffCode: true,
							}),
						)
						.resolve(TrackAgentEvent, AgentMessage.CompletedTrack())
						.resolve(WritePrompt, AgentMessage.SucceededWriteClipboard({ generation: 1 }))
						.resolve(WaitCopyStatus, AgentMessage.CompletedWaitCopyStatus({ generation: 1 }))
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a member copies the public key, and sees no private key field", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* opened
					s.resolve(FetchConnectKeys, ready(null))
						.expect(HtmlLocator.label("Public key"))
						.toExist()
						.expect(HtmlLocator.label("Private key"))
						.toBeAbsent()
						.resolve(ResolveConnectWindow, ConnectMessage.ResolvedWindow({ window: WINDOW }))
						.resolve(FetchConnectOverview, ConnectMessage.FailedLoadOverview())
				}),
			),
		).resolves.toBeUndefined())

	it("a member who cannot read the keys gets the settings note", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* opened
					s.resolve(FetchConnectKeys, ConnectMessage.LoadedKeys({ keys: { _tag: "Failed" } }))
						.resolve(ResolveConnectWindow, ConnectMessage.ResolvedWindow({ window: WINDOW }))
						.resolve(FetchConnectOverview, ConnectMessage.FailedLoadOverview())
						.expect(HtmlLocator.role("link", { name: "Ingestion settings" }))
						.toHaveAttribute("href", "/settings/ingestion")
						// A failed status read makes no claim either way, matching Settings > Ingestion.
						.expect(Locator.text("Status unknown"))
						.toExist()
						.expect(Locator.text("Waiting for telemetry"))
						.toBeAbsent()
				}),
			),
		).resolves.toBeUndefined())

	it("the MCP card links straight into Cursor and VS Code, and to every other client", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* opened
					const endpoint = `${mcpUrl}/mcp`
					s.expect(HtmlLocator.role("link", { name: /Add to Cursor/ }))
						.toHaveAttribute("href", cursorInstallUrl(endpoint))
						.expect(HtmlLocator.role("link", { name: /Add to VS Code/ }))
						.toHaveAttribute("href", vscodeInstallUrl(endpoint))
						.expect(HtmlLocator.role("link", { name: /All clients/ }))
						.toHaveAttribute("href", "/settings/mcp")
						.expect(Locator.text(endpoint))
						.toExist()
						.resolve(FetchConnectKeys, ready("maple_sk_x"))
						.resolve(ResolveConnectWindow, ConnectMessage.ResolvedWindow({ window: WINDOW }))
						.resolve(FetchConnectOverview, ConnectMessage.FailedLoadOverview())
				}),
			),
		).resolves.toBeUndefined())
})

describe("connect panel agent prompt", () => {
	it("without the key the prompt cannot be copied, and says why", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* shownPrompt("")
					// A prompt without the key would send to a placeholder ingest drops, so it cannot be copied.
					s.expect(HtmlLocator.role("button", { name: "Copy prompt" }))
						.toHaveAttribute("disabled", "")
						.expect(
							Locator.text(
								"The prompt needs your ingest key, which has not loaded. Reload the page, or ask an admin for access to Ingestion settings.",
							),
						)
						.toExist()
				}),
			),
		).resolves.toBeUndefined())
})

describe("connect panel poll", () => {
	it("polls only once the first window resolved, and a poll re-reads the clock", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* opened
					expect(s.current.subscriptions()).not.toContain(POLL)
					s.resolve(FetchConnectKeys, ready("maple_sk_x")).resolve(
						ResolveConnectWindow,
						ConnectMessage.ResolvedWindow({ window: WINDOW }),
					)
					expect(s.current.subscriptions()).toContain(POLL)
					s.resolve(FetchConnectOverview, ConnectMessage.SucceededLoadOverview({ services: [] }))
						.subscription(POLL, ConnectMessage.TickedPoll())
						.expectHas(ResolveConnectWindow.make())
						.resolve(ResolveConnectWindow, ConnectMessage.ResolvedWindow({ window: LATER }))
						.expectHas(FetchConnectOverview.make({ window: LATER, pinnedNamespace: "prod" }))
						.resolve(FetchConnectOverview, ConnectMessage.SucceededLoadOverview({ services: [] }))
				}),
			),
		).resolves.toBeUndefined())

	it("a poll during a slow overview read waits for it, and the slow answer lands", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* opened
					const services = [{ serviceName: "checkout", spanCount: 3 }]
					s.resolve(FetchConnectKeys, ready("maple_sk_x"))
						.resolve(ResolveConnectWindow, ConnectMessage.ResolvedWindow({ window: WINDOW }))
						.keepPending(FetchConnectOverview)
						.subscription(POLL, ConnectMessage.TickedPoll())
					// The poll sent nothing: the slow read is the only work out.
					s.expectExact(FetchConnectOverview.make({ window: WINDOW, pinnedNamespace: "prod" }))
					s.resolve(FetchConnectOverview, ConnectMessage.SucceededLoadOverview({ services }))
						.expect(Locator.text("Connected · 1 service"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())

	it("a failed poll keeps the services already found", () =>
		expect(
			scene(
				Effect.gen(function* () {
					const s = yield* opened
					const services = [{ serviceName: "checkout", spanCount: 3 }]
					s.resolve(FetchConnectKeys, ready("maple_sk_x"))
						.resolve(ResolveConnectWindow, ConnectMessage.ResolvedWindow({ window: WINDOW }))
						.resolve(FetchConnectOverview, ConnectMessage.SucceededLoadOverview({ services }))
						.subscription(POLL, ConnectMessage.TickedPoll())
						.resolve(ResolveConnectWindow, ConnectMessage.ResolvedWindow({ window: LATER }))
						.resolve(FetchConnectOverview, ConnectMessage.FailedLoadOverview())
						.expect(Locator.text("Connected · 1 service"))
						.toExist()
				}),
			),
		).resolves.toBeUndefined())
})
