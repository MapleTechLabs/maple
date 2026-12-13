/** Form values and read responses for the destination dialog tests. */
import { AlertDestinationId } from "@maple/domain/http"
import {
	encodePublicId,
	PublicIdPrefixes,
	V2ChatConnector,
	type V2ChatDestination,
} from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import type { DestinationForm } from "./form"
import type { OrgMember } from "../../pages/alerts/model/shared/org-members"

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
	channels?: Answer<ReadonlyArray<V2ChatDestination>>
	members?: Answer<ReadonlyArray<OrgMember>>
	linear?:
		| Readonly<{
				status?: Answer<LinearStatusAnswer>
				teams?: Answer<ReadonlyArray<LinearTeamAnswer>>
				/** `undefined` while the session is read. */
				grants?: ReadonlyArray<Policy.Permission> | undefined
		  }>
		| undefined
}>

export const DIALOG_ID = "alert-destination"
export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const failure = toLoadFailure(new Error("The API is down"))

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
export const slackUnlinked = connector("slack", "Slack", [])
export const teamsUnlinked = connector("teams", "Microsoft Teams", [])

export const channels: ReadonlyArray<V2ChatDestination> = [
	{ id: "C1", name: "incidents", private: false },
	{ id: "C2", name: "ops", private: true },
]

export const TOKEN = "123456:abcdefghijklmnopqrstuvwxyz0123456789"
