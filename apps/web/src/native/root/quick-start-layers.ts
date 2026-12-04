// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Every service `/quick-start` asks for, live (its fixtures list the same set as fakes). */
import { ReadSetupKeys } from "../queries/overview"
import { ListBillingPlans } from "../queries/settings-billing"
import { connectLayers } from "../pages/sources/connect/ConnectPage"
import {
	AttachOnboardingPlan,
	OpenCheckout,
	RefreshCatalogPlans,
	TrackCheckout,
} from "../pages/onboarding/pricing/messages"
import { agentHandoffLayers } from "../pages/onboarding/quick-start/AgentHandoff"
import {
	ChooseRegion,
	FollowChosenRegion,
	InviteTeammate,
	LoadConnected,
	LoadConnectPresence,
	LoadLiveFindings,
	LoadQuickStartState,
	LoadTeam,
	PeekOAuthReturn,
	SaveQuickStartState,
	SendTestTrace,
	TrackConnectEvent,
	TrackMemberInvited,
	TrackStepCompleted,
} from "../pages/onboarding/quick-start/messages"

export const AgentHandoffLayers = [
	LoadQuickStartState.layer,
	SaveQuickStartState.layer,
	TrackStepCompleted.layer,
	TrackConnectEvent.layer,
	PeekOAuthReturn.layer,
	ChooseRegion.layer,
	FollowChosenRegion.layer,
	ReadSetupKeys.layer,
	LoadConnectPresence.layer,
	LoadConnected.layer,
	SendTestTrace.layer,
	LoadLiveFindings.layer,
	LoadTeam.layer,
	InviteTeammate.layer,
	TrackMemberInvited.layer,
	...agentHandoffLayers,
	ListBillingPlans.layer,
	AttachOnboardingPlan.layer,
	RefreshCatalogPlans.layer,
	OpenCheckout.layer,
	TrackCheckout.layer,
	...connectLayers,
] as const
