// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The provider cards' writes the connect fixtures do not answer otherwise: each never answers, so a
 * lab or test that mounts a flow needs no API and drives a write itself.
 */
import { Effect, Layer } from "effect"
import {
	DisconnectChatWorkspace,
	InstallChat,
	LinkChatIdentity,
	SaveChatFeatures,
	UnlinkChatIdentity,
} from "../../integrations/providers/chat-commands"
import {
	ConfirmGcpRemoval,
	CopyGcpPrompt,
	DeleteGcpConnector,
	RetryGcpScripts,
	UpdateGcpConnector,
} from "../../integrations/providers/gcp-queries"
import {
	DeleteGithubRepository,
	SetGithubAuditCategory,
	SetGithubAuditLog,
	SetGithubCiTraces,
	SetGithubPrReviewMany,
	SetGithubTrackedBranch,
	TrackReviewReposToggled,
} from "../../integrations/providers/github-model"
import {
	SavePlanetscaleFeatures,
	SelectPlanetscaleOrganization,
} from "../../integrations/providers/planetscale-model"
import { SelectGithubInstallation } from "../../integrations/detail/detail-commands"

export const unansweredCardWrites = Layer.mergeAll(
	InstallChat.toLayer(() => Effect.never),
	LinkChatIdentity.toLayer(() => Effect.never),
	UnlinkChatIdentity.toLayer(() => Effect.never),
	DisconnectChatWorkspace.toLayer(() => Effect.never),
	SaveChatFeatures.toLayer(() => Effect.never),
	ConfirmGcpRemoval.toLayer(() => Effect.never),
	CopyGcpPrompt.toLayer(() => Effect.never),
	DeleteGcpConnector.toLayer(() => Effect.never),
	RetryGcpScripts.toLayer(() => Effect.never),
	UpdateGcpConnector.toLayer(() => Effect.never),
	DeleteGithubRepository.toLayer(() => Effect.never),
	SetGithubAuditCategory.toLayer(() => Effect.never),
	SetGithubAuditLog.toLayer(() => Effect.never),
	SetGithubCiTraces.toLayer(() => Effect.never),
	SetGithubTrackedBranch.toLayer(() => Effect.never),
	SetGithubPrReviewMany.toLayer(() => Effect.never),
	TrackReviewReposToggled.toLayer(() => Effect.void),
	SavePlanetscaleFeatures.toLayer(() => Effect.never),
	SelectPlanetscaleOrganization.toLayer(() => Effect.never),
	SelectGithubInstallation.toLayer(() => Effect.never),
)
