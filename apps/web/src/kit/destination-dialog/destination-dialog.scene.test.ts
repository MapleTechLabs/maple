// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The destination dialog's behaviour, as the Foldkit dialog's scene tests held it.
import { AlertDestinationId } from "@maple/domain/http"
import type { V2TelegramChat } from "@maple/domain/http/v2"
import { Component } from "effect/ui"
import { HtmlLocator, HtmlScene } from "effect/ui/html/testing"
import { Locator } from "effect/ui/testing"
import { Combobox, ComboboxEvents } from "@maple/views/kit/Combobox"
import { Select, SelectEvents } from "@maple/views/kit/Select"
import { defaultDestinationForm } from "@maple/web-data/alerts/form-utils"
import { Array as Arr, Effect, Schema, type Scope, String as Str } from "effect"
import { describe, expect, it } from "vitest"
import * as ChatConnect from "../../pages/alerts/model/shared/chat-connect"
import { CHANNEL_COMBOBOX_ID } from "./chat"
import { MEMBER_COMBOBOX_ID } from "./email"
import { oncallMembers } from "../../pages/alerts/model/shared/oncall-test-fixtures"
import { RefreshChatConnectors, RefreshLinear } from "./data"
import { entryModel } from "./def"
import { DestinationDialogNoDeps } from "./DestinationDialog"
import { destinationFixtureProps } from "./fixtures"
import { TEAM_SELECT_ID } from "./linear"
import {
	ConnectLinear,
	CreateDestination,
	type DestinationDialogModel,
	DestinationDialogEvents as Events,
	DestinationDialogMessage as Msg,
	DetectTelegramChats,
	UpdateDestination,
} from "./messages"
import {
	channels,
	type DestinationState,
	EDITED_ID,
	failure,
	MEMBER,
	slackLinked,
	slackUnlinked,
	teamsUnlinked,
	TOKEN,
} from "./states"

const run = <E>(steps: Effect.Effect<void, E, Scope.Scope>) => Effect.runPromise(Effect.scoped(steps))
const button = (name: string | RegExp) => HtmlLocator.role("button", { name })
const text = (value: string) => Locator.text(value)

const CREATED = Schema.decodeSync(AlertDestinationId)("0199a001-0000-7000-8000-0000000000ff")
const NEW = defaultDestinationForm()
const CONNECTED = { connected: true, revoked: false, workspaceName: "Acme" }
const TEAMS = [{ id: "team_eng", key: "ENG", name: "Engineering" }]

/** The dialog opened on `state`'s form, `model` over its entry Model. */
const given = (
	state: DestinationState,
	model: Partial<DestinationDialogModel> = {},
	isEmailAvailable = false,
) =>
	Effect.gen(function* () {
		const props = destinationFixtureProps(state, isEmailAvailable)
		const s = yield* HtmlScene.make(DestinationDialogNoDeps, props)
		s.given({ ...entryModel(props), ...model }, {})
		return s
	})

type S = Effect.Success<ReturnType<typeof given>>

const args = (s: S) => s.pending[0]?.command.args

/** The queries the dialog asks for, by name (a disabled one has no args). */
const asked = (s: S) =>
	Arr.map(
		Arr.filter(s.queryInfo, (info) => info.args !== undefined),
		(info) => info.name,
	)

describe("destination dialog", () => {
	it("reads the chat connectors for a new destination's picker, never for an edit", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const fresh = yield* given({ form: NEW })
					expect(asked(fresh)).toContain("connectors")
					fresh.loaded("connectors", [])
					const edit = yield* given({
						form: defaultDestinationForm("webhook"),
						editingId: EDITED_ID,
					})
					expect(asked(edit)).not.toContain("connectors")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("creates a webhook destination from its URL; a failure stays open and says why", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: NEW })
					s.loaded("connectors", [])
					s.click(button(/^Webhook/))
					s.type(
						HtmlLocator.role("textbox", { name: "Webhook URL" }),
						"https://hooks.acme.test/new",
					)
					s.click(button("Add Webhook destination")).expectExact(CreateDestination)
					expect(args(s)).toMatchObject({
						payload: {
							type: "webhook",
							url: "https://hooks.acme.test/new",
							name: "hooks.acme.test",
						},
					})
					// A second submit while the first is out sends nothing.
					s.keepPending(CreateDestination).expect(button("Add Webhook destination")).toBeDisabled()
					s.resolve(CreateDestination, Msg.FailedSave({ message: "nope" }))
					s.emitted(
						Events.Toast({
							type: "error",
							title: "Couldn't save destination",
							description: "nope",
						}),
					)
					s.click(button("Add Webhook destination")).expectExact(CreateDestination)
					s.resolve(CreateDestination, Msg.SucceededSave({ id: CREATED, isCreate: true }))
					s.emitted(Events.Created({ id: CREATED }), Events.Closed())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an edit saves the destination in place and says so", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						form: defaultDestinationForm("webhook"),
						editingId: EDITED_ID,
					})
					s.type(HtmlLocator.role("textbox", { name: "Name" }), "Ops hook")
					s.click(button("Save changes")).expectExact(UpdateDestination)
					expect(args(s)).toMatchObject({
						id: EDITED_ID,
						payload: { type: "webhook", name: "Ops hook" },
					})
					s.resolve(UpdateDestination, Msg.SucceededSave({ id: EDITED_ID, isCreate: false }))
					s.emitted(
						Events.Toast({ type: "success", title: "Destination updated", description: "" }),
						Events.Closed(),
					)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Detect chats fills its own token's only chat, never an older token's", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						form: defaultDestinationForm("telegram"),
						isProviderLocked: true,
					})
					const chatId = HtmlLocator.role("textbox", { name: "Chat ID" })
					s.type(HtmlLocator.label("Bot token"), TOKEN)
					s.click(button("Detect chats")).expectExact(DetectTelegramChats)
					expect(args(s)).toEqual({ botToken: TOKEN })
					const chat: V2TelegramChat = { id: "-100777", title: "On-call", type: "group" }
					s.resolve(
						DetectTelegramChats,
						Msg.SucceededDetectChats({ botToken: "999999:an-older-token", chats: [chat] }),
					)
					s.expect(chatId).toHaveValue("")
					s.click(button("Detect chats"))
					s.resolve(
						DetectTelegramChats,
						Msg.SucceededDetectChats({ botToken: TOKEN, chats: [chat] }),
					)
					s.expect(chatId).toHaveValue("-100777")
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a linked Slack workspace lists its channels; picking one makes the destination savable", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: NEW })
					s.loaded("connectors", [slackLinked])
					s.click(button(/^Slack/))
					expect(Arr.map(s.queryInfo, (info) => info.name)).toContain("channels")
					s.loaded("channels", channels)
					s.expect(HtmlLocator.role("combobox", { name: "Channel" })).toExist()
					s.expect(button("Add Slack destination")).toBeDisabled()
					s.childEmit(
						Combobox,
						`${CHANNEL_COMBOBOX_ID}-listed`,
						ComboboxEvents.ChangedValue({ value: "#ops (private)" }),
					)
					s.click(button("Add Slack destination")).expectExact(CreateDestination)
					expect(args(s)).toMatchObject({ payload: { type: "chat", channel_id: "C2" } })
					s.resolve(CreateDestination, Msg.SucceededSave({ id: CREATED, isCreate: true }))
					s.emitted(Events.Created({ id: CREATED }), Events.Closed())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("linking a chat workspace from here needs integrations:manage", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: NEW, grants: MEMBER })
					s.loaded("connectors", [slackUnlinked])
					s.expect(button(/^Slack/)).toBeDisabled()
					const admin = yield* given({ form: NEW })
					admin.loaded("connectors", [slackUnlinked])
					admin.expect(button(/^Slack/)).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Connect on an unlinked Slack links it in a popup, then the new workspace is the form's", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: NEW })
					s.loaded("connectors", [slackUnlinked, teamsUnlinked])
					s.click(button(/^Slack/))
					s.expect(text("Finish in the Slack window. This form stays as it is.")).toExist()
					const key = Arr.findFirst(s.subscriptions, Str.startsWith("destination-chat-connect"))
					expect(key._tag).toBe("Some")
					const subscription = key._tag === "Some" ? key.value : ""
					s.subscription(
						subscription,
						Msg.GotChatConnect({ message: ChatConnect.Message.SucceededStart({ attempt: 1 }) }),
					)
					s.expectHas(RefreshChatConnectors)
					s.resolve(RefreshChatConnectors, Component.noop)
					// The workspace the popup linked is listed now: it becomes the form's, and the popup closes.
					s.loaded("connectors", [slackLinked, teamsUnlinked])
					s.expect(HtmlLocator.role("combobox", { name: "Channel" })).toExist()
					expect(s.subscriptions).not.toContain(subscription)
					s.loaded("channels", channels)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a blocked popup frees the tile and says to allow pop-ups", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: NEW })
					s.loaded("connectors", [slackUnlinked])
					s.click(button(/^Slack/))
					const key = Arr.findFirst(s.subscriptions, Str.startsWith("destination-chat-connect"))
					s.subscription(
						key._tag === "Some" ? key.value : "",
						Msg.GotChatConnect({ message: ChatConnect.Message.BlockedPopup({ attempt: 1 }) }),
					)
					s.emitted(
						Events.Toast({
							type: "error",
							title: "Your browser blocked the Slack window",
							description: "Allow pop-ups for this site, then try connecting again.",
						}),
					)
					s.expect(text("Connect a Slack workspace, then pick a channel.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Linear checks the connection, then a picked team is saved as the destination's", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: defaultDestinationForm("linear"), isProviderLocked: true })
					s.expect(text("Checking your Linear connection…")).toExist()
					s.loaded("linearStatus", CONNECTED)
					s.loaded("linearTeams", TEAMS)
					s.expect(button("Add Linear destination")).toBeDisabled()
					s.childEmit(Select, TEAM_SELECT_ID, SelectEvents.ChangedValue({ value: "team_eng" }))
					s.click(button("Add Linear destination")).expectExact(CreateDestination)
					expect(args(s)).toMatchObject({ payload: { type: "linear", team_id: "team_eng" } })
					s.resolve(CreateDestination, Msg.SucceededSave({ id: CREATED, isCreate: true }))
					s.emitted(Events.Created({ id: CREATED }), Events.Closed())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("Linear not connected offers to connect it in a popup, and re-reads it once the popup closes", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: defaultDestinationForm("linear"), isProviderLocked: true })
					s.loaded("linearStatus", { connected: false, revoked: false, workspaceName: null })
					s.expect(button("Add Linear destination")).toBeDisabled()
					s.click(button("Connect Linear")).expectExact(ConnectLinear)
					expect(args(s)).toEqual({ attempt: 1 })
					s.resolve(ConnectLinear, Msg.CompletedLinearConnect({ attempt: 1, outcome: "Closed" }))
					s.expectExact(RefreshLinear)
					s.resolve(RefreshLinear, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a blocked Linear popup asks to allow pop-ups instead of leaving the page", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: defaultDestinationForm("linear"), isProviderLocked: true })
					s.loaded("linearStatus", { connected: false, revoked: false, workspaceName: null })
					s.click(button("Connect Linear"))
					s.resolve(ConnectLinear, Msg.CompletedLinearConnect({ attempt: 1, outcome: "Blocked" }))
					s.expect(text("Allow pop-ups for Maple, then try again.")).toExist()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("connecting Linear follows integrations:manage", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({
						form: defaultDestinationForm("linear"),
						isProviderLocked: true,
						grants: MEMBER,
					})
					s.loaded("linearStatus", { connected: false, revoked: false, workspaceName: null })
					s.expect(button("Connect Linear")).toBeDisabled()
					s.expect(button("Check again")).toHaveAttribute("disabled", false)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("an edit's stored team the workspace no longer lists is cleared", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						{
							form: defaultDestinationForm("linear"),
							isProviderLocked: true,
						},
						{
							form: {
								...defaultDestinationForm("linear"),
								linearTeamId: "team_gone",
								linearTeamName: "Gone",
							},
						},
					)
					s.loaded("linearStatus", CONNECTED)
					s.loaded("linearTeams", TEAMS)
					s.expect(button("Add Linear destination")).toBeDisabled()
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a failed teams read re-checks the connection once", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given({ form: defaultDestinationForm("linear"), isProviderLocked: true })
					s.loaded("linearStatus", CONNECTED)
					s.loadFailed("linearTeams", failure)
					s.expectExact(RefreshLinear)
					s.resolve(RefreshLinear, Component.noop)
				}),
			),
		).resolves.toBeUndefined()
	})

	it("a save in flight finishes first: closing waits for it", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						{ form: defaultDestinationForm("webhook") },
						{
							form: { ...defaultDestinationForm("webhook"), url: "https://hooks.acme.test" },
						},
					)
					s.loaded("connectors", [])
					s.click(button("Add Webhook destination"))
						.expectExact(CreateDestination)
						.keepPending(CreateDestination)
					s.expect(button("Cancel")).toBeDisabled()
					s.check((current) => expect(current.emitted).toEqual([]))
					s.resolve(CreateDestination, Msg.SucceededSave({ id: CREATED, isCreate: true }))
					s.emitted(Events.Created({ id: CREATED }), Events.Closed())
				}),
			),
		).resolves.toBeUndefined()
	})

	it("email recipients are picked by name and their chips read the name", async () => {
		await expect(
			run(
				Effect.gen(function* () {
					const s = yield* given(
						{ form: defaultDestinationForm("email"), isProviderLocked: true },
						{},
						true,
					)
					const [ada] = oncallMembers
					s.loaded("members", oncallMembers)
					s.expect(button("Add Email destination")).toBeDisabled()
					s.childEmit(
						Combobox,
						MEMBER_COMBOBOX_ID,
						ComboboxEvents.ChangedSelection({ selected: [ada?.userId ?? ""], cause: "Picked" }),
					)
					s.expect(button(`Remove ${ada?.name ?? ""}`)).toExist()
					s.click(button("Add Email destination")).expectExact(CreateDestination)
					expect(args(s)).toMatchObject({
						payload: { type: "email", member_user_ids: [ada?.userId] },
					})
					s.resolve(CreateDestination, Msg.SucceededSave({ id: CREATED, isCreate: true }))
					s.emitted(Events.Created({ id: CREATED }), Events.Closed())
				}),
			),
		).resolves.toBeUndefined()
	})
})
