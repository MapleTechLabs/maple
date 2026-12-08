import { AppRoute, hrefOf } from "../../../route/index"
import type { OAuthReturnOutcome } from "./oauth-return"
import type { Model } from "./model"

type Search = Model["search"]

/** A chat return's outcome, as the `chat*` search params `chatCallbackOf` toasts and strips. */
export const chatSearchOf = (
	outcome: OAuthReturnOutcome,
	chat: NonNullable<OAuthReturnOutcome["chat"]>,
): Search => {
	const ok = outcome.status === "success"
	const integration = outcome.connector === null ? {} : { integration: `chat-${outcome.connector}` }
	const reason = ok || chat.reason === null ? {} : { chat_reason: chat.reason }
	if (chat.kind === "workspace") {
		const name = chat.name === null ? {} : { chat_workspace: chat.name }
		return { ...integration, chat: ok ? "connected" : "error", ...name, ...reason }
	}
	const name = chat.name === null ? {} : { chat_identity_name: chat.name }
	return { ...integration, chat_identity: ok ? "linked" : "error", ...name, ...reason }
}

export const hrefOfSearch = (search: Search) => hrefOf(AppRoute.Integrations({ search }))
