/** The chat connectors' card states: the Foldkit baselines, the Effect UI parity test and the lab draw each. */
import * as Policy from "@maple/domain/policy"
import { encodePublicId, PublicIdPrefixes, V2ChatConnectorList } from "@maple/domain/http/v2"
import { Array as Arr, Schema } from "effect"
import { FAILURE, MEMBER } from "../detail/piece-states"

const WORKSPACE_IDS = [
	encodePublicId(PublicIdPrefixes.chatWorkspace, "7d2e4f60-1a3b-4c5d-8e9f-0a1b2c3d4e5f"),
	encodePublicId(PublicIdPrefixes.chatWorkspace, "8e3f5a71-2b4c-4d6e-9fa0-1b2c3d4e5f60"),
]

const workspace = (id: string, name: string, externalId: string, isAlerting: boolean) => ({
	id,
	object: "chat_workspace" as const,
	connector: "hazel",
	external_workspace_id: externalId,
	name,
	settings: {},
	alerts_enabled: isAlerting,
	direct_messages_enabled: true,
	assistant_enabled: true,
	created_at: "2026-09-10T12:00:00.000Z",
})

type ListOptions = Readonly<{
	available?: boolean
	supportsIdentity?: boolean
	identity?: boolean
	workspaces?: number
	/** The workspaces' alerts switch (default on). */
	isAlerting?: boolean
}>

/** The connector list with Hazel as `options` has it. */
export const chatList = (options: ListOptions = {}) =>
	Schema.decodeSync(V2ChatConnectorList)({
		object: "chat_connector_list",
		data: [
			{
				id: "hazel",
				object: "chat_connector",
				name: "Hazel",
				available: options.available ?? true,
				supports_identity: options.supportsIdentity ?? true,
				...(options.identity === true && {
					identity: {
						external_user_id: "U42",
						display_name: "Ada Lovelace",
						created_at: "2026-09-12T09:00:00.000Z",
					},
				}),
				workspaces: Arr.take(
					[
						workspace(WORKSPACE_IDS[0] ?? "", "Acme Shop", "T1", options.isAlerting ?? true),
						workspace(WORKSPACE_IDS[1] ?? "", "Acme Ops", "T2", options.isAlerting ?? true),
					],
					options.workspaces ?? 0,
				),
			},
		],
	})

export const CHAT_CONNECTED = chatList({ workspaces: 1 })

/** The first workspace's id as the API decodes it. */
export const CHAT_WORKSPACE = Arr.getUnsafe(Arr.getUnsafe(CHAT_CONNECTED.data, 0).workspaces, 0).id

export type ChatCase = Readonly<{
	/** The connector list's answer; absent: still loading. */
	status?: Readonly<{ ok: V2ChatConnectorList }> | Readonly<{ failed: typeof FAILURE }>
	grants?: ReadonlyArray<Policy.Permission>
	/** The install or the account link in flight. */
	busy?: "install" | "identity"
	/** The first workspace's disconnect asked, or confirmed and in flight. */
	dialog?: "open" | "pending"
	/** Answering turned off and saving, or that save failed. */
	save?: "saving" | "failed"
}>

export const CHAT_SAVE_ERROR = "Workspace not found"

export const CHAT_STATES: ReadonlyArray<readonly [string, ChatCase]> = [
	["loading", {}],
	["failed", { status: { failed: FAILURE } }],
	["not-connected", { status: { ok: chatList() } }],
	["not-configured", { status: { ok: chatList({ available: false }) } }],
	["installing", { status: { ok: chatList() }, busy: "install" }],
	["connected", { status: { ok: CHAT_CONNECTED } }],
	["connected-member", { status: { ok: CHAT_CONNECTED }, grants: MEMBER }],
	["linked", { status: { ok: chatList({ workspaces: 1, identity: true }) } }],
	["linking", { status: { ok: CHAT_CONNECTED }, busy: "identity" }],
	["no-identity", { status: { ok: chatList({ workspaces: 1, supportsIdentity: false }) } }],
	["two-workspaces", { status: { ok: chatList({ workspaces: 2 }) } }],
	["disconnect-open", { status: { ok: CHAT_CONNECTED }, dialog: "open" }],
	["disconnect-pending", { status: { ok: CHAT_CONNECTED }, dialog: "pending" }],
	["saving", { status: { ok: CHAT_CONNECTED }, save: "saving" }],
	["save-failed", { status: { ok: CHAT_CONNECTED }, save: "failed" }],
]
