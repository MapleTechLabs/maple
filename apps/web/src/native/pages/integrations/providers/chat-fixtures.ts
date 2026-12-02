// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The chat card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Layer } from "effect"
import { type ChatCardModel, initChatCard, savedChatFeatures } from "../../../../page/integrations/chat"
import { ChatConnectors } from "../../../queries/integrations"
import { TrackIntegration } from "../detail/detail-commands"
import type { ProviderCardProps } from "../detail/provider-card"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { ChatCardDef, chatCardImpl } from "./chat"
import {
	DisconnectChatWorkspace,
	InstallChat,
	LinkChatIdentity,
	SaveChatFeatures,
	UnlinkChatIdentity,
} from "./chat-commands"
import { CHAT_SAVE_ERROR, CHAT_WORKSPACE, type ChatCase } from "./chat-states"

/** The card's props in `case` on `chat-hazel`: its grants and the shared dialog's state. */
export const chatProps = (c: ChatCase): ProviderCardProps => ({
	integration: "chat-hazel",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: c.dialog !== undefined, isPending: false },
	connectedVersion: 0,
})

/** The connector list answering as `case` has it (never, while loading); every write succeeds. */
export const chatLayer = (c: ChatCase) =>
	Layer.mergeAll(
		ChatConnectors.toLayer(() =>
			c.status === undefined
				? Effect.never
				: "ok" in c.status
					? Effect.succeed(c.status.ok)
					: Effect.fail(c.status.failed),
		),
		InstallChat.toLayer(() => Effect.void),
		LinkChatIdentity.toLayer(() => Effect.void),
		UnlinkChatIdentity.toLayer(() => Effect.void),
		DisconnectChatWorkspace.toLayer(() => Effect.void),
		SaveChatFeatures.toLayer(() => Effect.void),
		TrackIntegration.toLayer(() => Effect.void),
	)

const featuresOf = (c: ChatCase): Pick<ChatCardModel, "features" | "featuresWorkspaceId"> => {
	const workspace =
		c.status !== undefined && "ok" in c.status
			? Arr.findFirst(
					Arr.flatMap(c.status.ok.data, (entry) => entry.workspaces),
					() => true,
				)
			: undefined
	if (c.save === undefined || workspace === undefined || workspace._tag === "None")
		return { features: initChatCard().features, featuresWorkspaceId: null }
	const saved = savedChatFeatures(workspace.value)
	return c.save === "saving"
		? {
				features: {
					draft: { ...saved, assistantEnabled: !saved.assistantEnabled },
					isSaving: true,
					error: null,
				},
				featuresWorkspaceId: CHAT_WORKSPACE,
			}
		: {
				features: {
					draft: null,
					isSaving: false,
					error: toLoadFailure(new Error(CHAT_SAVE_ERROR)).message,
				},
				featuresWorkspaceId: CHAT_WORKSPACE,
			}
}

/** The card's Model as `case` left it. */
export const chatModelOf = (c: ChatCase): ChatCardModel => ({
	...initChatCard(),
	busy: c.busy === "install" ? "install" : c.dialog === "pending" ? CHAT_WORKSPACE : null,
	identityBusy: c.busy === "identity",
	confirmId: c.dialog === undefined ? null : CHAT_WORKSPACE,
	...featuresOf(c),
})

/** The card entered in `case`'s state. */
export const seededChatCard = (c: ChatCase) =>
	ChatCardDef.make({ ...chatCardImpl, init: ($) => $.set(chatModelOf(c)) })
