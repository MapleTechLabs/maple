/**
 * `/quick-start` over fake requests, for the lab: progress is not saved, a region save and a checkout
 * never leave, an invitation is not sent. The drawer's `/sources/new` flow reads fixture sources and
 * integration statuses, and its writes never answer.
 */
import { Component } from "effect/ui"
import { Html } from "effect/ui/html"
import type { SignalPresence } from "@maple/views/data/signal-presence"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Effect, Record as Rec, Result, Schema } from "effect"
import { type LabAgentState, labAgentRun, labHandoff } from "../../../lab/onboarding-agent-fixture"
import type { QuickStartState } from "../model/quick-start-state"
import { Navigate, RefreshCustomer, ShowToast } from "../../../app-requests"
import { CopyMigrationPrompt, GetMigration, WriteMigrationPrompt } from "../../../queries/migration"
import { ReadSetupKeys, type SetupKeys } from "../../../queries/overview"
import { ListBillingPlans } from "../../../queries/settings-billing"
import { AttachOnboardingPlan, OpenCheckout, RefreshCatalogPlans, TrackCheckout } from "../pricing/messages"
import { STARTUP } from "../select-plan/test-states"
import { AgentMessage, LoadAgentRun, MintHandoff, ResolveArm, TrackAgentEvent } from "./agent-messages"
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
	QuickStartMessage,
	SaveQuickStartState,
	SendSetupEmail,
	RefreshSetupKeys,
	SendTestTrace,
	StartCardCheckout,
	StartTrial,
	TrackMemberInvited,
	TrackStepCompleted,
	TrackStepViewed,
	TrackConnectEvent,
} from "./messages"
import { QuickStartProps } from "./model"
import { MIGRATION_AT } from "../../migration/fixture-migration"
import { MigrationMessage } from "../../migration/messages"
import { migrationPrompt } from "../../migration/prompt"
import { QuickStartPage } from "./QuickStartPage"
import { connectFixtureData } from "../../sources/connect/connect-fixtures"
import { CONNECT_SOURCES } from "../../sources/connect/connect-states"

/** What the fake reads answer. */
export type QuickStartFixture = Readonly<{
	state: QuickStartState
	agent: LabAgentState
	keys: SetupKeys
	/** Signals arriving on the connect and live screens. */
	present: ReadonlyArray<string>
	connected: Readonly<Record<string, boolean>>
	invitations: ReadonlyArray<string>
	/** A new org's trial never answers, or is refused, so the plan cards take over. */
	trial: "starting" | "refused"
	/** The migration a copied prompt starts, and whether one is already open. */
	migration: "none" | "open"
}>

const STARTED_MIGRATION = MIGRATION_AT.waiting_for_agent

const PRESENT: SignalPresence = { status: "present", lastSeenMs: 1 }

const runOf = (agent: LabAgentState) =>
	agent === "none" || agent === "control"
		? null
		: agent === "unclaimed"
			? { ...labAgentRun("waiting"), status: "expired" as const }
			: labAgentRun(agent)

const layersOf = (fixture: QuickStartFixture) =>
	[
		LoadQuickStartState.toLayer(() =>
			Effect.succeed(QuickStartMessage.LoadedQuickStartState({ state: fixture.state })),
		),
		SaveQuickStartState.toLayer(() => Effect.succeed(QuickStartMessage.Completed())),
		TrackStepCompleted.toLayer(() => Effect.succeed(QuickStartMessage.Completed())),
		TrackStepViewed.toLayer(() => Effect.succeed(QuickStartMessage.Completed())),
		StartCardCheckout.toLayer(() => Effect.never),
		StartTrial.toLayer(() =>
			fixture.trial === "refused" ? Effect.succeed(QuickStartMessage.RefusedTrial()) : Effect.never,
		),
		TrackConnectEvent.toLayer(() => Effect.succeed(QuickStartMessage.Completed())),
		PeekOAuthReturn.toLayer(() => Effect.succeed(QuickStartMessage.Completed())),
		// The region is chosen, then the step stays saving: a real one reloads the org or leaves.
		ChooseRegion.toLayer(({ region }) =>
			Effect.succeed(QuickStartMessage.SucceededChooseRegion({ region })),
		),
		FollowChosenRegion.toLayer(() => Effect.never),
		ReadSetupKeys.toLayer(() => Effect.succeed(fixture.keys)),
		LoadConnectPresence.toLayer(() =>
			Effect.succeed(
				QuickStartMessage.LoadedPresence({
					result: Result.succeed(
						Rec.fromEntries(Arr.map(fixture.present, (signal) => [signal, PRESENT])),
					),
				}),
			),
		),
		LoadConnected.toLayer(() =>
			Effect.succeed(QuickStartMessage.LoadedConnected({ connected: fixture.connected })),
		),
		SendSetupEmail.toLayer(({ surface }) =>
			Effect.succeed(QuickStartMessage.SucceededEmailSetup({ surface })),
		),
		SendTestTrace.toLayer(() => Effect.succeed(QuickStartMessage.SucceededSendTestTrace())),
		LoadLiveFindings.toLayer(() =>
			Effect.succeed(
				QuickStartMessage.LoadedLiveFindings({
					result: Result.succeed(
						fixture.present.length === 0
							? { serviceCount: 0, ownServiceCount: 0, slowest: null, mostErrors: null }
							: {
									serviceCount: 3,
									ownServiceCount: 3,
									slowest: { serviceName: "checkout", p95LatencyMs: 812 },
									mostErrors: { serviceName: "payments", errorRate: 0.042 },
								},
					),
				}),
			),
		),
		LoadTeam.toLayer(() =>
			Effect.succeed(
				QuickStartMessage.LoadedTeam({
					name: "Acme",
					canManage: true,
					invitations: fixture.invitations,
				}),
			),
		),
		InviteTeammate.toLayer(({ email }) => Effect.succeed(QuickStartMessage.SucceededInvite({ email }))),
		TrackMemberInvited.toLayer(() => Effect.succeed(QuickStartMessage.Completed())),
		ResolveArm.toLayer(() =>
			Effect.succeed(
				AgentMessage.ResolvedArm({ arm: fixture.agent === "control" ? "control" : "handoff" }),
			),
		),
		MintHandoff.toLayer(() =>
			Effect.succeed(
				fixture.agent === "control"
					? AgentMessage.SkippedMint({ clipboard: "not_attempted" })
					: AgentMessage.SucceededMint({ handoff: labHandoff(), clipboard: "not_attempted" }),
			),
		),
		LoadAgentRun.toLayer(() =>
			Effect.succeed(AgentMessage.SucceededLoadRun({ run: runOf(fixture.agent) })),
		),
		GetMigration.toLayer(() => Effect.succeed(fixture.migration === "open" ? STARTED_MIGRATION : null)),
		CopyMigrationPrompt.toLayer(({ source, sentence }) =>
			Effect.succeed(
				MigrationMessage.SettledPrompt({
					source,
					clipboard: "written",
					started: {
						prompt: migrationPrompt(sentence, {
							code: "maple_mg_lab",
							apiUrl: "https://api.maple.dev",
						}),
						migration: STARTED_MIGRATION,
					},
					failure: null,
				}),
			),
		),
		WriteMigrationPrompt.toLayer(({ source }) =>
			Effect.succeed(MigrationMessage.WrotePrompt({ source, isWritten: true })),
		),
		TrackAgentEvent.toLayer(() => Effect.succeed(AgentMessage.CompletedTrack())),
		ListBillingPlans.toLayer(() => Effect.succeed([STARTUP])),
		AttachOnboardingPlan.toLayer(() => Effect.never),
		RefreshCatalogPlans.toLayer(() => Effect.void),
		RefreshSetupKeys.toLayer(() => Effect.void),
		OpenCheckout.toLayer(() => Effect.void),
		TrackCheckout.toLayer(() => Effect.void),
		RefreshCustomer.toLayer(() => Effect.void),
		ShowToast.toLayer(() => Effect.void),
		Navigate.toLayer(() => Effect.void),
		connectFixtureData({ list: CONNECT_SOURCES }),
	] as const

/** The page with the root's part the lab stands in for: the account cluster. */
const QuickStartLab = Html.component({
	name: "QuickStartLab",
	props: QuickStartProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		QuickStartPage(h, {
			props: h.props,
			slots: { account: Typography(h, { size: "xs", tone: "muted" }).children("Account") },
		}),
})

export const quickStartFixturePage = (fixture: QuickStartFixture) =>
	QuickStartLab.pipe(Component.provide(layersOf(fixture)))
