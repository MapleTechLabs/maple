// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The chat card's own messages. */
import { UiSchema } from "@effect/ui"
import { type ChatConnectorId, ChatWorkspaceId } from "@maple/primitives"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Schema } from "effect"
import { chatConnectorOf, integrationOfSearch } from "../../../../page/integrations/catalog"
import { ChatFeatureFlag } from "../../../../page/integrations/chat"
import type { ProviderCardProps } from "../detail/provider-card"

export const ChatCardMessage = UiSchema.TaggedEnum({
	ClickedInstall: {},
	CompletedInstall: { failure: Schema.NullOr(LoadFailure) },
	ClickedIdentity: {},
	CompletedIdentity: { kind: Schema.Literals(["link", "unlink"]), failure: Schema.NullOr(LoadFailure) },
	ClickedDisconnect: { workspaceId: ChatWorkspaceId },
	ClosedDisconnect: {},
	ConfirmedDisconnect: {},
	CompletedDisconnect: { failure: Schema.NullOr(LoadFailure) },
	ToggledFeature: { workspaceId: ChatWorkspaceId, flag: ChatFeatureFlag },
	CompletedFeatures: { failure: Schema.NullOr(LoadFailure) },
	ClickedRetry: {},
})
export type ChatCardMessage = typeof ChatCardMessage.Type

/** The connector the page shows (`chat-<connector>`), if it names one. */
export const connectorOfProps = (props: ProviderCardProps): ChatConnectorId | null => {
	const integration = integrationOfSearch(props.integration)
	return integration === null ? null : chatConnectorOf(integration)
}
