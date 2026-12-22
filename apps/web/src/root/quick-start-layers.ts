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
	RefreshSetupKeys,
	SaveQuickStartState,
	SendSetupEmail,
	SendTestTrace,
	StartCardCheckout,
	StartTrial,
	TrackConnectEvent,
	TrackMemberInvited,
	TrackStepCompleted,
	TrackStepViewed,
} from "../pages/onboarding/quick-start/messages"

export const AgentHandoffLayers = [
	LoadQuickStartState.layer,
	SaveQuickStartState.layer,
	TrackStepCompleted.layer,
	TrackStepViewed.layer,
	StartTrial.layer,
	StartCardCheckout.layer,
	TrackConnectEvent.layer,
	PeekOAuthReturn.layer,
	ChooseRegion.layer,
	FollowChosenRegion.layer,
	ReadSetupKeys.layer,
	RefreshSetupKeys.layer,
	LoadConnectPresence.layer,
	LoadConnected.layer,
	SendTestTrace.layer,
	SendSetupEmail.layer,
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
