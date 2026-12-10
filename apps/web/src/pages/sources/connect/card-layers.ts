// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** What a connect flow needs provided: the status reads, the popup, the integration writes and every card's own. */
import { integrationQueryLayers } from "../../../queries/integrations"
import { ConnectWindow } from "../../integrations/detail/connect-window"
import {
	CompleteOAuthReturn,
	DisconnectIntegration,
	SelectGithubInstallation,
	TrackIntegration,
} from "../../integrations/detail/detail-commands"
import { providerCardLayers } from "../../integrations/detail/provider-cards"
import { RetryStatuses } from "../../integrations/hub-messages"

export const connectCardLayers = [
	...integrationQueryLayers,
	RetryStatuses.layer,
	ConnectWindow.layer,
	DisconnectIntegration.layer,
	CompleteOAuthReturn.layer,
	TrackIntegration.layer,
	SelectGithubInstallation.layer,
	...providerCardLayers,
] as const
