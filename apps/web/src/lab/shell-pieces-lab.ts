/**
 * The native shell's pieces in each of their states, for the labs that showed the Foldkit shell's:
 * `/lab/trial-banners`, `/lab/onboarding-checklist` and `/lab/shell`'s on-call pill.
 */
import { Html } from "effect/ui/html"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Number as Num, Array as Arr, Schema } from "effect"
import type { OnCallStatus } from "../root/shell/oncall"
import { BillingBanners } from "../shell/BillingBanners"
import { CHECKLIST_STATES, NOW_MS as CHECKLIST_NOW_MS } from "../shell/checklist-fixtures"
import { ChecklistPanel, PillLabel, ProgressChip, RewardCallout } from "../shell/checklist-view"
import { NO_TIP, OnCallPill, plainTip } from "../shell/OnCallPill"

const Noop = Schema.Literal("noop")
const NOOP: typeof Noop.Type = "noop"

// --- trial banners -------------------------------------------------------------------------------

const DAY = 86_400_000
const BANNERS_NOW_MS = Date.UTC(2026, 10, 25, 12)

const balance = (usage: number) => ({
	granted: 100,
	usage,
	remaining: Num.ReducerMax.combine(0, Num.subtract(100, usage)),
})

const onTrial = (daysLeft: number, usage: { logs: number; traces: number; metrics: number }) =>
	Schema.decodeSync(BillingCustomer)({
		id: "org_lab",
		subscriptions: [
			{
				planId: "trial",
				status: "active",
				trialEndsAt: Num.sum(BANNERS_NOW_MS, Num.multiply(daysLeft, DAY)),
			},
		],
		balances: {
			logs: balance(usage.logs),
			traces: balance(usage.traces),
			metrics: balance(usage.metrics),
		},
	})

const BANNER_STATES: ReadonlyArray<readonly [string, BillingCustomer]> = [
	["Logs and metrics at their cap", onTrial(9, { logs: 100, traces: 40, metrics: 100 })],
	["Last days", onTrial(2, { logs: 30, traces: 12, metrics: 5 })],
	["Data just started flowing", onTrial(13, { logs: 0.4, traces: 1.2, metrics: 0 })],
	["Traces nearing the cap", onTrial(9, { logs: 30, traces: 86, metrics: 5 })],
	[
		// As Autumn returns it: the ended trial's row deleted, the trial kept in `trialsUsed`.
		"Trial ended",
		Schema.decodeSync(BillingCustomer)({
			id: "org_lab",
			subscriptions: [],
			trialsUsed: [{ planId: "trial" }],
		}),
	],
]

/** Every no-card trial banner, one under the other. */
export const TrialBannersLab = Html.component({
	name: "TrialBannersLab",
	model: Schema.Struct({}),
	message: Noop,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		VStack(h, { gap: "6", className: "mx-auto w-full max-w-4xl py-6" }).children(
			...Arr.map(BANNER_STATES, ([label, customer]) =>
				VStack(h, { gap: "1" })
					.key(label)
					.children(
						Eyebrow(h, { className: "px-4", as: "div" }, [label]),
						...BillingBanners(h, {
							customer,
							isQuotaApproachingDismissed: false,
							isTrialOfferDismissed: false,
							canManageBilling: true,
							nowMs: BANNERS_NOW_MS,
							onDismissQuota: NOOP,
							onDismissTrialOffer: NOOP,
							onUpdatePaymentMethod: NOOP,
						}),
					),
			),
		),
})

// --- onboarding checklist ------------------------------------------------------------------------

const CHECKLIST_MESSAGES = {
	pointer: NOOP,
	gotIt: NOOP,
	step: NOOP,
	claim: NOOP,
	done: NOOP,
}

/** The top bar pill's face and the panel it opens, per state; nothing is claimed. */
export const OnboardingChecklistLab = Html.component({
	name: "OnboardingChecklistLab",
	model: Schema.Struct({}),
	message: Noop,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		h.div
			.class("mx-auto grid w-full max-w-6xl grid-cols-1 gap-8 p-6 md:grid-cols-2 xl:grid-cols-3")
			.children(
				...Arr.map(CHECKLIST_STATES, (state) =>
					VStack(h, { gap: "2" })
						.key(state.name)
						.children(
							Eyebrow(h, { as: "div" }, [state.name]),
							HStack(h, {
								gap: "2",
								align: "center",
								className: "w-fit rounded-md border px-2 py-1 text-xs",
							}).children(
								Icon(h, "StarIcon", { size: 14, className: "text-primary" }),
								PillLabel(h, state.checklist, CHECKLIST_NOW_MS),
								ProgressChip(h, state.checklist.completed_count, state.checklist.total_count),
							),
							!state.isSeen && !state.isOpen
								? RewardCallout(h, state.checklist, CHECKLIST_MESSAGES)
								: h.div.class("w-80 rounded-lg border bg-popover").children(
										ChecklistPanel(
											h,
											{
												checklist: state.checklist,
												canClaim: Policy.can(state.grants, "billing:manage"),
												isJustClaimed: state.isJustClaimed,
												isClaimPending: state.isClaimPending,
												claimError: state.claimError,
												nowMs: CHECKLIST_NOW_MS,
											},
											CHECKLIST_MESSAGES,
										),
									),
						),
				),
			),
})

// --- on-call pill --------------------------------------------------------------------------------

const onCall = (until: { short: string; rest: string } | null, otherSchedules = 0): OnCallStatus => ({
	_tag: "OnCall",
	scheduleName: "Checkout primary",
	otherSchedules,
	until,
})

const ONCALL_STATES: ReadonlyArray<readonly [string, OnCallStatus]> = [
	["On call", onCall({ short: "Mon 09:00", rest: "(UTC), 25 Jan" })],
	["On call, open ended, two more schedules", onCall(null, 2)],
	["Not on call", { _tag: "NotOnCall" }],
	["No schedules (no pill)", { _tag: "NoSchedules" }],
]

/** The sidebar's on-call pill in each state, open and as the collapsed rail draws it. */
export const OnCallPillLab = Html.component({
	name: "OnCallPillLab",
	model: Schema.Struct({}),
	message: Noop,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		VStack(h, { gap: "6", className: "max-w-xl p-6" }).children(
			...Arr.map(ONCALL_STATES, ([label, status]) =>
				VStack(h, { gap: "2" })
					.key(label)
					.children(
						Eyebrow(h, { as: "div" }, [label]),
						HStack(h, { gap: "6", align: "start" }).children(
							h.ul
								.class("w-60 rounded-lg border bg-sidebar p-2")
								.children(...OnCallPill(h, { status, tip: NO_TIP, isRail: false })),
							h.ul
								.attrs({
									"data-collapsible": "icon",
									class: "group w-12 rounded-lg border bg-sidebar p-2",
								})
								.children(...OnCallPill(h, { status, tip: plainTip, isRail: true })),
						),
					),
			),
		),
})

/** A page body that only points at the shell around it. */
export const ShellNoteLab = Html.component({
	name: "ShellNoteLab",
	props: Schema.Struct({ note: Schema.String }),
	model: Schema.Struct({}),
	message: Noop,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => EmptyMessage(h).children(h.props.note),
})
