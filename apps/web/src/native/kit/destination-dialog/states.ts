/** The destination dialog's states, as answers and edits both dialog versions are drawn from. */
import { AlertDestinationId, type AlertDestinationType } from "@maple/domain/http"
import {
	encodePublicId,
	PublicIdPrefixes,
	V2ChatConnector,
	type V2ChatDestination,
	type V2TelegramChat,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { defaultDestinationForm } from "@maple/web-data/alerts/form-utils"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import type { DestinationForm } from "../../../page/alerts/destination/form"
import { oncallMembers } from "../../../page/alerts/shared/oncall-test-fixtures"
import type { OrgMember } from "../../../page/alerts/shared/org-members"

export type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

export type LinearStatusAnswer = Readonly<{
	connected: boolean
	revoked: boolean
	workspaceName: string | null
}>
export type LinearTeamAnswer = Readonly<{ id: string; key: string; name: string }>

export type DestinationState = Readonly<{
	/** The form it opened on; `editingId` set is an edit. */
	form: DestinationForm
	editingId?: AlertDestinationId | undefined
	isProviderLocked?: boolean | undefined
	grants?: ReadonlyArray<Policy.Permission> | undefined
	/** `undefined` while the connectors are read. */
	connectors?: ReadonlyArray<V2ChatConnector> | undefined
	/** A workspace connect popup is out for this connector. */
	waitingFor?: "slack" | "teams" | undefined
	/** Edits made after it opened. */
	edits?: Partial<DestinationForm> | undefined
	telegram?:
		| Readonly<{
				chats?: ReadonlyArray<V2TelegramChat> | undefined
				error?: string | undefined
				isDetecting?: boolean | undefined
		  }>
		| undefined
	channels?: Answer<ReadonlyArray<V2ChatDestination>>
	members?: Answer<ReadonlyArray<OrgMember>>
	linear?:
		| Readonly<{
				status?: Answer<LinearStatusAnswer>
				teams?: Answer<ReadonlyArray<LinearTeamAnswer>>
				/** `undefined` while the session is read. */
				grants?: ReadonlyArray<Policy.Permission> | undefined
				isConnecting?: boolean | undefined
				connectNote?: "Blocked" | "Failed" | undefined
		  }>
		| undefined
	isSaving?: boolean | undefined
	brokenLogos?: ReadonlyArray<string> | undefined
}>

export const DIALOG_ID = "alert-destination"
export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const failure = toLoadFailure(new Error("The API is down"))
export const notConnected: LoadFailure = {
	...failure,
	code: "integration_not_connected",
	message: "Slack is not connected anymore.",
}
export const forbidden: LoadFailure = { ...failure, type: "permission_error", message: "Forbidden" }

export const EDITED_ID = Schema.decodeSync(AlertDestinationId)("0199a001-0000-7000-8000-0000000000aa")

export const workspaceIdOf = (n: number) =>
	encodePublicId(PublicIdPrefixes.chatWorkspace, `0199a0d5-0000-7000-8000-00000000000${n}`)

const workspaceWire = (n: number, name: string) => ({
	id: workspaceIdOf(n),
	object: "chat_workspace",
	connector: "slack",
	external_workspace_id: `T0${n}`,
	name,
	settings: {},
	alerts_enabled: true,
	direct_messages_enabled: true,
	assistant_enabled: true,
	created_at: "2026-09-01T00:00:00.000Z",
})

export const connector = (
	id: string,
	name: string,
	workspaces: ReadonlyArray<ReturnType<typeof workspaceWire>>,
	available = true,
): V2ChatConnector =>
	Schema.decodeUnknownSync(V2ChatConnector)({
		id,
		object: "chat_connector",
		name,
		available,
		workspaces,
		supports_identity: true,
	})

export const slackLinked = connector("slack", "Slack", [workspaceWire(1, "Acme Shop")])
export const slackTwo = connector("slack", "Slack", [
	workspaceWire(1, "Acme Shop"),
	workspaceWire(2, "Acme Labs"),
])
export const slackUnlinked = connector("slack", "Slack", [])
export const teamsUnlinked = connector("teams", "Microsoft Teams", [])
export const discordLinked = connector("discord", "Discord", [workspaceWire(3, "Acme Gaming")])

export const channels: ReadonlyArray<V2ChatDestination> = [
	{ id: "C1", name: "incidents", private: false },
	{ id: "C2", name: "ops", private: true },
]

export const TOKEN = "123456:abcdefghijklmnopqrstuvwxyz0123456789"
export const chats: ReadonlyArray<V2TelegramChat> = [
	{ id: "-100777", title: "On-call", type: "group" },
	{ id: "42", title: "ada", type: "private" },
]

const typed = (type: AlertDestinationType, edits: Partial<DestinationForm> = {}): DestinationForm => ({
	...defaultDestinationForm(type),
	...edits,
})

const chatForm = (edits: Partial<DestinationForm> = {}): DestinationForm =>
	typed("chat", {
		chatConnector: "slack",
		chatWorkspaceId: slackLinked.workspaces[0]?.id ?? null,
		...edits,
	})

const CONNECTED: LinearStatusAnswer = { connected: true, revoked: false, workspaceName: "Acme" }
const TEAMS: ReadonlyArray<LinearTeamAnswer> = [
	{ id: "team_eng", key: "ENG", name: "Engineering" },
	{ id: "team_ops", key: "OPS", name: "Operations" },
]

const NEW = defaultDestinationForm()

/** Email recipients need Clerk: these are drawn with it on. */
export const EMAIL_STATES: ReadonlyArray<readonly [string, DestinationState]> = [
	["email-loading", { form: typed("email"), isProviderLocked: true }],
	["email-members", { form: typed("email"), isProviderLocked: true, members: { ok: oncallMembers } }],
	[
		"email-picked",
		{
			form: typed("email", { memberUserIds: [oncallMembers[0]?.userId ?? ""] }),
			isProviderLocked: true,
			members: { ok: oncallMembers },
		},
	],
]

export const DESTINATION_STATES: ReadonlyArray<readonly [string, DestinationState]> = [
	["new-loading", { form: NEW }],
	["new-no-connectors", { form: NEW, connectors: [] }],
	["new-connectors", { form: NEW, connectors: [slackLinked, teamsUnlinked, discordLinked] }],
	["new-two-workspaces", { form: NEW, connectors: [slackTwo] }],
	["new-unlinked-member", { form: NEW, grants: MEMBER, connectors: [slackUnlinked, teamsUnlinked] }],
	["new-connect-waiting", { form: NEW, connectors: [slackUnlinked, teamsUnlinked], waitingFor: "slack" }],
	["new-broken-logo", { form: NEW, connectors: [], brokenLogos: ["webhook"] }],
	["locked-pagerduty", { form: typed("pagerduty"), isProviderLocked: true }],
	[
		"pagerduty-bad-key",
		{ form: typed("pagerduty"), isProviderLocked: true, edits: { integrationKey: "abc" } },
	],
	["discord", { form: typed("discord"), isProviderLocked: true, edits: { webhookUrl: "https://x" } }],
	[
		"google-chat-bad",
		{ form: typed("google-chat"), isProviderLocked: true, edits: { webhookUrl: "https://x" } },
	],
	[
		"teams-bad",
		{ form: typed("microsoft-teams"), isProviderLocked: true, edits: { webhookUrl: "http://x" } },
	],
	[
		"incident-io-bad",
		{ form: typed("incident-io"), isProviderLocked: true, edits: { incidentIoAlertSourceId: "x/y" } },
	],
	[
		"webhook-filled",
		{ form: typed("webhook"), connectors: [], edits: { url: "https://hooks.acme.test", name: "Ops" } },
	],
	["telegram", { form: typed("telegram"), isProviderLocked: true }],
	[
		"telegram-token",
		{ form: typed("telegram"), isProviderLocked: true, edits: { telegramBotToken: TOKEN } },
	],
	[
		"telegram-detecting",
		{
			form: typed("telegram"),
			isProviderLocked: true,
			edits: { telegramBotToken: TOKEN },
			telegram: { isDetecting: true },
		},
	],
	[
		"telegram-chats",
		{
			form: typed("telegram"),
			isProviderLocked: true,
			edits: { telegramBotToken: TOKEN },
			telegram: { chats },
		},
	],
	[
		"telegram-none",
		{
			form: typed("telegram"),
			isProviderLocked: true,
			edits: { telegramBotToken: TOKEN },
			telegram: { chats: [] },
		},
	],
	[
		"telegram-error",
		{
			form: typed("telegram"),
			isProviderLocked: true,
			edits: { telegramBotToken: TOKEN },
			telegram: { error: "Unauthorized" },
		},
	],
	["email-no-clerk", { form: typed("email"), isProviderLocked: true }],
	["chat-loading", { form: chatForm(), connectors: [slackLinked] }],
	["chat-channels", { form: chatForm(), connectors: [slackLinked], channels: { ok: channels } }],
	[
		"chat-picked",
		{
			form: chatForm({ chatChannelId: "C2", chatChannelName: "ops" }),
			connectors: [slackLinked],
			channels: { ok: channels },
		},
	],
	["chat-empty", { form: chatForm(), connectors: [slackLinked], channels: { ok: [] } }],
	[
		"chat-not-connected",
		{ form: chatForm(), connectors: [slackLinked], channels: { failed: notConnected } },
	],
	["chat-forbidden", { form: chatForm(), connectors: [slackLinked], channels: { failed: forbidden } }],
	["chat-failed", { form: chatForm(), connectors: [slackLinked], channels: { failed: failure } }],
	[
		"chat-no-workspace",
		{
			form: typed("chat", { chatConnector: "slack", name: "Old", chatChannelName: "ops" }),
			editingId: EDITED_ID,
		},
	],
	["linear-checking", { form: typed("linear"), isProviderLocked: true }],
	[
		"linear-status-failed",
		{
			form: typed("linear"),
			isProviderLocked: true,
			linear: { status: { failed: failure }, grants: ENGINEER },
		},
	],
	[
		"linear-not-connected",
		{
			form: typed("linear"),
			isProviderLocked: true,
			linear: {
				status: { ok: { connected: false, revoked: false, workspaceName: null } },
				grants: ENGINEER,
			},
		},
	],
	[
		"linear-not-connected-member",
		{
			form: typed("linear"),
			isProviderLocked: true,
			linear: {
				status: { ok: { connected: false, revoked: false, workspaceName: null } },
				grants: MEMBER,
			},
		},
	],
	[
		"linear-revoked-blocked",
		{
			form: typed("linear"),
			isProviderLocked: true,
			linear: {
				status: { ok: { ...CONNECTED, revoked: true } },
				grants: ENGINEER,
				connectNote: "Blocked",
			},
		},
	],
	[
		"linear-connecting",
		{
			form: typed("linear"),
			isProviderLocked: true,
			linear: {
				status: { ok: { connected: false, revoked: false, workspaceName: null } },
				grants: ENGINEER,
				isConnecting: true,
			},
		},
	],
	[
		"linear-teams-loading",
		{
			form: typed("linear"),
			isProviderLocked: true,
			linear: { status: { ok: CONNECTED }, grants: ENGINEER },
		},
	],
	[
		"linear-teams",
		{
			form: typed("linear"),
			isProviderLocked: true,
			linear: { status: { ok: CONNECTED }, teams: { ok: TEAMS }, grants: ENGINEER },
		},
	],
	[
		"linear-team-picked",
		{
			form: typed("linear", { linearTeamId: "team_ops", linearTeamName: "Operations" }),
			isProviderLocked: true,
			linear: { status: { ok: CONNECTED }, teams: { ok: TEAMS }, grants: ENGINEER },
		},
	],
	[
		"linear-no-teams",
		{
			form: typed("linear"),
			isProviderLocked: true,
			linear: { status: { ok: CONNECTED }, teams: { ok: [] }, grants: ENGINEER },
		},
	],
	["edit-webhook", { form: typed("webhook", { name: "Ops hook" }), editingId: EDITED_ID }],
	["edit-disabled", { form: typed("pagerduty", { name: "Paging", enabled: false }), editingId: EDITED_ID }],
	["edit-unnamed", { form: typed("webhook"), editingId: EDITED_ID }],
	[
		"saving",
		{ form: typed("webhook"), connectors: [], edits: { url: "https://hooks.acme.test" }, isSaving: true },
	],
]
