import { Command, Component, Subscription, UiSchema, type View } from "effect/ui"
import { Html } from "effect/ui/html"
import { V2OnboardingChecklist } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { readLocalStorage, writeLocalStorage } from "@maple/ui/lib/local-storage"
import { displayError } from "@maple/web-data/lib/error-messages"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Popover, PopoverPortal, PopoverWithTrigger } from "@maple/views/kit/Popover"
import { Number as Num, Clock, Duration, Effect, Option, Schedule, Schema, Stream } from "effect"
import { trackProduct } from "../data/analytics"
import { SessionTenant } from "../data/session-tenant"
import { MapleApiV2Client } from "../platform/api-clients"
import {
	ChecklistPanel,
	isPillShown,
	PillLabel,
	ProgressChip,
	RewardCallout,
	type ChecklistMessages,
} from "./checklist-view"

// The Clerk top bar's reward pill (Effect UI), as `shell/onboarding-checklist`: the checklist read once per
// org (the root keys this by org), its one-time pointer, the popover with the claim, a 1 s countdown while in
// progress, and a re-read on navigation when the answer is stale. The component owns the popover's state.

export const POPOVER_ID = "onboarding-checklist"
const SEEN_PREFIX = "maple-onboarding-reward-seen-v3-"
/** How old an in-progress answer must be before a navigation reads it again. */
const STALE_AFTER = Duration.seconds(30)

export const ChecklistMessage = UiSchema.TaggedEnum({
	SucceededLoadChecklist: { checklist: V2OnboardingChecklist, nowMs: Schema.Number },
	FailedLoadChecklist: {},
	LoadedViewer: {
		grants: Schema.Array(Policy.PermissionName),
		seenKey: Schema.String,
		isSeen: Schema.Boolean,
	},
	RequestedOpen: {},
	RequestedClose: {},
	ClickedPointer: {},
	ClickedGotIt: {},
	ClickedStep: {},
	ClickedClaim: {},
	ClickedDone: {},
	SucceededClaim: {},
	FailedClaim: { message: Schema.String },
	TickedClock: { nowMs: Schema.Number },
	Navigated: {},
	CompletedSaveSeen: {},
})
export type ChecklistMessage = typeof ChecklistMessage.Type

/** `GET /v2/onboarding/checklist`, with the clock it was read at. */
export class LoadChecklist extends Command.Service<LoadChecklist>()("shell/LoadOnboardingChecklist", {
	success: ChecklistMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				Effect.gen(function* () {
					const checklist = yield* client.onboardingChecklist.retrieve()
					const nowMs = yield* Clock.currentTimeMillis
					return ChecklistMessage.SucceededLoadChecklist({ checklist, nowMs })
				}).pipe(Effect.orElseSucceed(() => ChecklistMessage.FailedLoadChecklist())),
		),
	)
}

/** The session's grants and this viewer's pointer memory for the org. */
export class LoadChecklistViewer extends Command.Service<LoadChecklistViewer>()("shell/LoadChecklistViewer", {
	success: ChecklistMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			SessionTenant,
			(session) => () =>
				Effect.map(session.get, (tenant) => {
					const seenKey = `${SEEN_PREFIX}${tenant.orgId}:${tenant.userId}`
					return ChecklistMessage.LoadedViewer({
						grants: tenant.permissions,
						seenKey,
						isSeen: Option.contains(readLocalStorage(seenKey), "true"),
					})
				}).pipe(
					Effect.orElseSucceed(() =>
						ChecklistMessage.LoadedViewer({ grants: [], seenKey: "", isSeen: true }),
					),
				),
		),
	)
}

export class SaveRewardSeen extends Command.Service<SaveRewardSeen>()("shell/SaveRewardSeen", {
	args: { key: Schema.String },
	success: ChecklistMessage,
}) {
	static readonly layer = this.toLayer(({ key }) =>
		Effect.sync(() => writeLocalStorage(key, "true")).pipe(
			Effect.as(ChecklistMessage.CompletedSaveSeen()),
		),
	)
}

/** `POST /v2/onboarding/checklist/claim`. */
export class ClaimReward extends Command.Service<ClaimReward>()("shell/ClaimOnboardingReward", {
	success: ChecklistMessage,
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.context<MapleApiV2Client>(),
			(context) => () =>
				Effect.gen(function* () {
					const client = yield* MapleApiV2Client
					yield* client.onboardingChecklist.claim()
					// `onboarding_reward_claimed` once the credit landed.
					yield* trackProduct("onboarding_reward_claimed")
					return ChecklistMessage.SucceededClaim()
				}).pipe(
					Effect.catch((error) =>
						Effect.succeed(
							ChecklistMessage.FailedClaim({ message: displayError(error).message }),
						),
					),
					Effect.provideContext(context),
				),
		),
	)
}

export const ChecklistModel = Schema.Struct({
	/** `null` until the first read lands (and when it fails): no pill. */
	checklist: Schema.NullOr(V2OnboardingChecklist),
	/** The session's permissions: claiming the credit needs `billing:manage`. */
	grants: Schema.Array(Policy.PermissionName),
	seenKey: Schema.NullOr(Schema.String),
	isSeen: Schema.Boolean,
	isOpen: Schema.Boolean,
	/** Keeps the popover on its "credits added" beat after a claim, until it closes. */
	isJustClaimed: Schema.Boolean,
	isClaimPending: Schema.Boolean,
	claimError: Schema.NullOr(Schema.String),
	nowMs: Schema.Number,
	/** The clock the last read landed at. */
	readAtMs: Schema.Number,
	isLoading: Schema.Boolean,
	/** A read asked for mid-flight that must see newer state (a claim) runs next. */
	isReadQueued: Schema.Boolean,
})
export type ChecklistModel = typeof ChecklistModel.Type

const ChecklistDef = Html.component({
	name: "OnboardingChecklist",
	// `path` is the page shown: a change is a navigation, which may re-read a stale answer.
	props: Schema.Struct({
		orgId: Schema.String,
		path: Schema.String,
		hasSmartAlerts: Schema.optionalKey(Schema.Boolean),
	}),
	model: ChecklistModel,
	message: ChecklistMessage,
})

type Impl = Parameters<typeof ChecklistDef.make>[0]
type Step = Parameters<Extract<Impl["update"], { readonly ClickedGotIt: unknown }>["ClickedGotIt"]>[0]

/** One read at a time; one asked for mid-flight is dropped, or queued when it must see newer state. */
const read = ($: Step, patch: Partial<ChecklistModel>, isQueued = false) =>
	$.model.isLoading
		? $.evolve({ ...patch, isReadQueued: $.model.isReadQueued || isQueued })
		: $.evolve({ ...patch, isLoading: true, isReadQueued: false }).run(LoadChecklist.make())

/** The read landed (or failed): a queued one starts now. */
const settle = ($: Step, patch: Partial<ChecklistModel>) =>
	$.model.isReadQueued
		? $.evolve({ ...patch, isReadQueued: false }).run(LoadChecklist.make())
		: $.evolve({ ...patch, isLoading: false })

/** Opening re-reads the checklist and retires the pointer. */
const opened = ($: Step) => {
	const next = read($, { isOpen: true, isSeen: true })
	return $.model.isSeen || $.model.seenKey === null
		? next
		: next.run(SaveRewardSeen.make({ key: $.model.seenKey }))
}

const closed = ($: Step) => $.evolve({ isOpen: false, isJustClaimed: false })

const isCounting = (model: ChecklistModel) => model.checklist?.status === "in_progress"

export const OnboardingChecklistNoDeps = ChecklistDef.make({
	init: ($) =>
		$.set({
			checklist: null,
			grants: [],
			seenKey: null,
			isSeen: true,
			isOpen: false,
			isJustClaimed: false,
			isClaimPending: false,
			claimError: null,
			nowMs: 0,
			readAtMs: 0,
			isLoading: true,
			isReadQueued: false,
		}).run(LoadChecklist.make(), LoadChecklistViewer.make()),
	update: {
		SucceededLoadChecklist: ($, { checklist, nowMs }) => settle($, { checklist, nowMs, readAtMs: nowMs }),
		FailedLoadChecklist: ($) => settle($, {}),
		LoadedViewer: ($, { grants, seenKey, isSeen }) =>
			$.evolve({ grants, seenKey: seenKey === "" ? null : seenKey, isSeen }),
		RequestedOpen: ($) => ($.model.isOpen ? $.model : opened($)),
		RequestedClose: closed,
		ClickedPointer: ($) => ($.model.isOpen ? $.model : opened($)),
		ClickedGotIt: ($) =>
			$.model.isSeen || $.model.seenKey === null
				? $.evolve({ isSeen: true })
				: $.evolve({ isSeen: true }).run(SaveRewardSeen.make({ key: $.model.seenKey })),
		ClickedStep: closed,
		ClickedDone: closed,
		ClickedClaim: ($) =>
			$.model.isClaimPending
				? $.model
				: $.evolve({ isClaimPending: true, claimError: null }).run(ClaimReward.make()),
		// A read already out may have left before the credit landed: the claim's own read follows it.
		SucceededClaim: ($) => read($, { isClaimPending: false, isJustClaimed: true }, true),
		FailedClaim: ($, { message }) => $.evolve({ isClaimPending: false, claimError: message }),
		TickedClock: ($, { nowMs }) => $.evolve({ nowMs }),
		// An in-progress checklist's steps are finished on other pages: a stale answer is read again.
		Navigated: ($) =>
			isCounting($.model) &&
			Num.subtract($.model.nowMs, $.model.readAtMs) >= Duration.toMillis(STALE_AFTER)
				? read($, {})
				: $.model,
		CompletedSaveSeen: ($) => $.model,
	},
	subscriptions: ($) => [
		// `useLiveClock({ intervalMs: 1000 })`: the countdown, while one is shown.
		isCounting($.model) &&
			Subscription.make("checklist-clock", "counting", () =>
				Stream.fromSchedule(Schedule.spaced(Duration.seconds(1))).pipe(
					Stream.mapEffect(() => Clock.currentTimeMillis),
					Stream.map((nowMs) => ChecklistMessage.TickedClock({ nowMs })),
				),
			),
		// Restarted by each new page: it reports the navigation once.
		Subscription.make("checklist-navigation", $.props.path, () =>
			Stream.make(ChecklistMessage.Navigated()),
		),
	],
	view: (h, model) => {
		const { checklist } = model
		if (checklist === null || !isPillShown(checklist, model.nowMs, model.isJustClaimed)) return h.text("")
		const messages: ChecklistMessages<ChecklistMessage> = {
			pointer: ChecklistMessage.ClickedPointer(),
			gotIt: ChecklistMessage.ClickedGotIt(),
			step: ChecklistMessage.ClickedStep(),
			claim: ChecklistMessage.ClickedClaim(),
			done: ChecklistMessage.ClickedDone(),
		}
		return ChecklistPill(h, {
			isOpen: model.isOpen,
			trigger: [
				Icon(h, "StarIcon", { className: "text-primary" }),
				PillLabel(h, checklist, model.nowMs),
				ProgressChip(h, checklist.completed_count, checklist.total_count),
			],
			isClaimable: checklist.status === "claimable",
			panel: ChecklistPanel(
				h,
				{
					checklist,
					canClaim: Policy.can(model.grants, "billing:manage"),
					hasSmartAlerts: h.props.hasSmartAlerts === true,
					isJustClaimed: model.isJustClaimed,
					isClaimPending: model.isClaimPending,
					claimError: model.claimError,
					nowMs: model.nowMs,
				},
				messages,
			),
			callout: !model.isSeen && !model.isOpen ? RewardCallout(h, checklist, messages) : null,
			onOpenChange: (open) =>
				open ? ChecklistMessage.RequestedOpen() : ChecklistMessage.RequestedClose(),
		})
	},
})

/** The pill and its popover; the panel only while open. */
export const ChecklistPill = <M, R = never>(
	h: Html.H<M>,
	inputs: Readonly<{
		isOpen: boolean
		isClaimable: boolean
		trigger: View.Children<M, R>
		panel: View.Content<M, R>
		callout: View.Content<M, R> | null
		onOpenChange: (open: boolean) => M
	}>,
) =>
	Popover(h, {
		key: POPOVER_ID,
		props: { id: POPOVER_ID, open: inputs.isOpen, align: "end" },
		onEmit: (event): M | undefined => inputs.onOpenChange(event._tag === "RequestedOpen"),
		view: (popover) =>
			h.div.class("relative").children(
				...PopoverWithTrigger(
					h,
					popover,
					popover.trigger(
						Button(
							h,
							{
								variant: "outline",
								size: "sm",
								className: "gap-2",
								isAccented: inputs.isClaimable,
								slot: "popover-trigger",
							},
							inputs.trigger,
						),
					),
					PopoverPortal(h, popover, {
						padding: "none",
						className: "w-[22rem] max-w-[calc(100vw-1rem)]",
					}).children(inputs.isOpen && inputs.panel),
				),
				inputs.callout,
			),
	})

export const onboardingChecklistLayers = [
	LoadChecklist.layer,
	LoadChecklistViewer.layer,
	SaveRewardSeen.layer,
	ClaimReward.layer,
] as const

export const OnboardingChecklist = OnboardingChecklistNoDeps.pipe(
	Component.provide(onboardingChecklistLayers),
)
