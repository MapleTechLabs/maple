// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The chat card in an HtmlScene: the install, the account link, a workspace's own disconnect through
// the page's dialog and its switches; and the page's chat return toast on a later search.
import { Component } from "@effect/ui"
import { HtmlLocator, HtmlScene } from "@effect/ui/html/testing"
import { Locator, Story } from "@effect/ui/testing"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Record as Rec, type Scope } from "effect"
import { describe, expect, it } from "vitest"
import { Navigate, ShowToast } from "../../../app-requests"
import { CompleteOAuthReturn, TrackIntegration } from "../detail/detail-commands"
import { FAILURE, MEMBER } from "../detail/piece-states"
import { ProviderCardEvents } from "../detail/provider-card"
import { hubFixtureProps } from "../hub-fixtures"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { IntegrationsHubMessage as HubMsg, STATUS_QUERY } from "../hub-messages"
import { ALL_ABSENT } from "../hub-states"
import { IntegrationsHubPageNoDeps } from "../IntegrationsHubPage"
import { ChatCardMessage } from "./chat"
import {
	DisconnectChatWorkspace,
	InstallChat,
	LinkChatIdentity,
	SaveChatFeatures,
	UnlinkChatIdentity,
} from "./chat-commands"
import { chatProps, seededChatCard } from "./chat-fixtures"
import { CHAT_CONNECTED, CHAT_WORKSPACE, type ChatCase, chatList } from "./chat-states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const text = (value: string) => Locator.text(value)
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const toggle = (name: string) => HtmlLocator.role("switch", { name })

const given = (c: ChatCase) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(seededChatCard(c), chatProps(c))
		if (c.status === undefined) s.keepPending("status")
		else if ("ok" in c.status) s.loaded("status", c.status.ok)
		else s.loadFailed("status", c.status.failed)
		return s
	})

/** The arguments of the writes in flight. */
const argsOf = (s: Readonly<{ pending: ReadonlyArray<{ readonly command: { readonly args: unknown } }> }>) =>
	Arr.map(s.pending, (run) => run.command.args)

const toast = (type: "success" | "error", title: string, description = "") =>
	ProviderCardEvents.RequestedToast({ type, title, description })

describe("chat card", () => {
	it("no workspace offers the install, which runs once and stays busy on success", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: chatList() } })
					s.expect(text("You'll approve the install in Hazel.")).toExist()
					s.click(button(/Add to Hazel/)).expectExact(InstallChat)
					expect(argsOf(s)).toEqual([{ connector: "hazel" }])
					s.expect(button(/Add to Hazel/)).toHaveAttribute("aria-busy", "true")
					s.resolve(InstallChat, Component.noop)
					s.expect(button(/Add to Hazel/)).toHaveAttribute("aria-busy", "true")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed install says so and frees the button", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: chatList() } })
					s.click(button(/Add to Hazel/)).expectExact(InstallChat)
					expect(argsOf(s)).toEqual([{ connector: "hazel" }])
					s.fail(InstallChat, FAILURE).emitted(
						toast("error", "Couldn't start the Hazel install", FAILURE.message),
					)
					s.expect(button(/Add to Hazel/)).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a connector this deployment has not configured cannot be installed", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: chatList({ available: false }) } })
					s.expect(button(/Add to Hazel/)).toHaveAttribute("disabled")
					s.expect(
						text("Hazel is not configured in this Maple deployment. Contact support."),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a workspace's disconnect asks the page for its dialog and keeps it pending until the workspace is gone", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: CHAT_CONNECTED } })
					s.click(button("Disconnect")).emitted(ProviderCardEvents.ClickedDisconnect())
					s.props(chatProps({ dialog: "open" }))
					s.expect(text("Disconnect Acme Shop?")).toExist()
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const c: ChatCase = { status: { ok: CHAT_CONNECTED }, dialog: "open" }
					const s = yield* Story.make(seededChatCard(c), chatProps(c))
					s.loaded("status", CHAT_CONNECTED)
					s.send(ChatCardMessage.ConfirmedDisconnect()).expectExact(DisconnectChatWorkspace)
					expect(argsOf(s)).toEqual([{ id: CHAT_WORKSPACE }])
					s.resolve(DisconnectChatWorkspace, Component.noop)
					s.emitted(
						ProviderCardEvents.ClosedDisconnect(),
						toast("success", "Workspace disconnected"),
					)
					s.expectExact(
						TrackIntegration.make({ event: "integration_disconnected", provider: "hazel" }),
					)
					s.resolve(TrackIntegration, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Escape while the removal runs keeps the dialog open", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const c: ChatCase = { status: { ok: CHAT_CONNECTED }, dialog: "pending" }
					const s = yield* Story.make(seededChatCard(c), chatProps(c))
					s.loaded("status", CHAT_CONNECTED)
					s.send(ChatCardMessage.ClosedDisconnect())
					expect(s.current.emitted).toEqual([])
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed disconnect closes the dialog with the reason", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* Story.make(
						seededChatCard({ dialog: "open" }),
						chatProps({ dialog: "open" }),
					)
					s.loaded("status", CHAT_CONNECTED)
					s.send(ChatCardMessage.ConfirmedDisconnect()).expectExact(DisconnectChatWorkspace)
					expect(argsOf(s)).toEqual([{ id: CHAT_WORKSPACE }])
					s.fail(DisconnectChatWorkspace, FAILURE).emitted(
						ProviderCardEvents.ClosedDisconnect(),
						toast("error", "Couldn't disconnect the workspace", FAILURE.message),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("links the viewer's own account, and unlinks a linked one", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: CHAT_CONNECTED } })
					s.click(button("Link your account")).expectExact(LinkChatIdentity)
					expect(argsOf(s)).toEqual([{ connector: "hazel" }])
					// The browser leaves for the platform: the button stays busy.
					s.resolve(LinkChatIdentity, Component.noop)
					s.expect(button("Link your account")).toHaveAttribute("aria-busy", "true")
				}),
			),
		).resolves.toBeUndefined()
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: chatList({ workspaces: 1, identity: true }) } })
					s.expect(text("Linked as Ada Lovelace")).toExist()
					s.click(button("Unlink")).expectExact(UnlinkChatIdentity)
					expect(argsOf(s)).toEqual([{ connector: "hazel" }])
					s.resolve(UnlinkChatIdentity, Component.noop).emitted(
						toast("success", "Account unlinked"),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed connector read offers Try again, which asks the page to re-read the connectors", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { failed: FAILURE } })
					s.expect(text("Couldn't load the Hazel integration")).toExist()
					s.click(button("Try again")).emitted(
						ProviderCardEvents.ClickedRetryStatus({ name: "chat" }),
					)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("chat feature switches", () => {
	it("turning answers off saves the workspace's switch; a failed save puts it back", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: CHAT_CONNECTED } })
					s.expect(toggle("Answer questions")).toHaveAttribute("aria-checked", "true")
					s.click(toggle("Answer questions")).expectExact(SaveChatFeatures)
					expect(argsOf(s)).toEqual([
						{ id: CHAT_WORKSPACE, flag: "assistantEnabled", enabled: false },
					])
					s.expect(toggle("Answer questions")).toHaveAttribute("aria-checked", "false")
					s.expect(toggle("Alert notifications")).toHaveAttribute("aria-disabled", "true")
					s.fail(SaveChatFeatures, toLoadFailure(new Error("Workspace not found")))
					s.expect(toggle("Answer questions")).toHaveAttribute("aria-checked", "true")
					s.expect(text("Couldn't save that change")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("chat card grants", () => {
	it("a member sees every switch locked, with the permission it needs", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: CHAT_CONNECTED }, grants: MEMBER })
					s.expect(toggle("Answer questions")).toHaveAttribute("aria-disabled", "true")
					s.expect(toggle("Alert notifications")).toHaveAttribute("aria-disabled", "true")
					s.expect(
						HtmlLocator.role("group", { name: Policy.denialFor("integrations:manage").message }),
					).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an admin's switches are live", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ status: { ok: CHAT_CONNECTED } })
					s.expect(toggle("Answer questions")).toHaveAttribute("aria-disabled", false)
					s.click(toggle("Answer questions")).expectExact(SaveChatFeatures)
					expect(argsOf(s)).toEqual([
						{ id: CHAT_WORKSPACE, flag: "assistantEnabled", enabled: false },
					])
					// The save answers once the connector list it invalidates re-reads.
					s.resolve(SaveChatFeatures, Component.noop)
					s.loaded("status", CHAT_CONNECTED)
				}),
			),
		).resolves.toBeUndefined()
	})
})

describe("chat return on the page", () => {
	const RETURN = {
		integration: "chat-hazel",
		chat: "connected",
		chat_workspace: "Acme",
	} as const

	const story = () =>
		Effect.gen(function* () {
			const s = yield* Story.make(IntegrationsHubPageNoDeps, {
				...hubFixtureProps("org_scene", { statuses: ALL_ABSENT, grants: Policy.allPermissions }),
				search: RETURN,
			})
			s.loaded("clock", INTEGRATIONS_NOW)
			s.loaded("grants", Policy.allPermissions)
			s.loaded("dataSourcesFlag", true)
			Arr.forEach(["customer", ...Rec.keys(STATUS_QUERY)] as const, (name) => s.keepPending(name))
			s.resolve(CompleteOAuthReturn, null)
			return s
		})

	it("a load with the return's params strips them without a toast; a later return toasts first", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* story()
					const strip = Navigate.make({
						url: "/integrations?integration=chat-hazel",
						isReplace: true,
					})
					s.send(HubMsg.ReadChatCallback({ href: "entry" })).expectExact(strip)
					s.resolve(Navigate, Component.noop)
					s.send(HubMsg.ReadChatCallback({ href: "later" })).expectExact(
						ShowToast.make({ type: "success", title: "Connected Acme", description: "" }),
						strip,
					)
					s.resolve(ShowToast, Component.noop)
					s.resolve(Navigate, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})
})
