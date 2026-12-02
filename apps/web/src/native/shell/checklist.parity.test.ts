// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Clerk top bar's reward pill and checklist popover, held to what the Foldkit shell draws
// (`shell/onboarding-checklist-view`): `__parity__/checklist-<state>.html`.
import { Html } from "@effect/ui/html"
import * as Policy from "@maple/domain/policy"
import { Icon } from "@maple/views/kit/Icon"
import { componentHtml, foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitPopover from "@maple/views/ui/popover"
import { Array as Arr, Layer, Option, Schema } from "effect"
import { describe, expect, it } from "vitest"
import * as Foldkit from "../../shell/onboarding-checklist"
import * as FoldkitView from "../../shell/onboarding-checklist-view"
import { ChecklistPanel, isPillShown, PillLabel, ProgressChip, RewardCallout } from "./checklist-view"
import { ChecklistPill } from "./OnboardingChecklist"
import { CHECKLIST_STATES, type ChecklistState, NOW_MS } from "./checklist-fixtures"

const foldkitModel = (state: ChecklistState): Foldkit.Model => ({
	...Foldkit.init(),
	checklist: state.checklist,
	grants: state.grants,
	seenKey: "seen",
	isSeen: state.isSeen,
	popover: FoldkitPopover.init("onboarding-checklist", { align: "end", isOpen: state.isOpen }),
	isJustClaimed: state.isJustClaimed,
	isClaimPending: state.isClaimPending,
	claimError: state.claimError,
	nowMs: NOW_MS,
	readAtMs: NOW_MS,
})

const foldkit = (state: ChecklistState) =>
	foldkitHtml<Foldkit.Message>((h) =>
		h.div(
			[],
			[
				h.submodel({
					slotId: "onboarding-checklist",
					model: foldkitModel(state),
					view: FoldkitView.view,
					toParentMessage: (message) => message,
				}),
			],
		),
	)

describe("onboarding checklist parity", () => {
	Arr.forEach(CHECKLIST_STATES, (state) => {
		it(`${state.name}: the Foldkit baseline`, async () => {
			await expect(await foldkit(state)).toMatchFileSnapshot(`__parity__/checklist-${state.name}.html`)
		})
	})
})

/** The pill drawn by the component's own view for a given state. */
const Probe = Html.component({
	name: "ChecklistProbe",
	props: Schema.Struct({ state: Schema.String }),
	model: Schema.Struct({}),
	message: Schema.String,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Option.match(
			Arr.findFirst(CHECKLIST_STATES, (state) => state.name === h.props.state),
			{
				onNone: () => h.text(""),
				onSome: (state) =>
					h.div.children(
						isPillShown(state.checklist, NOW_MS, state.isJustClaimed)
							? ChecklistPill(h, {
									isOpen: state.isOpen,
									isClaimable: state.checklist.status === "claimable",
									trigger: [
										Icon(h, "StarIcon", { className: "text-primary" }),
										PillLabel(h, state.checklist, NOW_MS),
										ProgressChip(
											h,
											state.checklist.completed_count,
											state.checklist.total_count,
										),
									],
									panel: ChecklistPanel(
										h,
										{
											checklist: state.checklist,
											canClaim: Policy.can(state.grants, "billing:manage"),
											isJustClaimed: state.isJustClaimed,
											isClaimPending: state.isClaimPending,
											claimError: state.claimError,
											nowMs: NOW_MS,
										},
										MESSAGES,
									),
									callout:
										!state.isSeen && !state.isOpen
											? RewardCallout(h, state.checklist, MESSAGES)
											: null,
									onOpenChange: (open) => (open ? "open" : "close"),
								})
							: h.text(""),
					),
			},
		),
})

const MESSAGES = { pointer: "pointer", gotIt: "got-it", step: "step", claim: "claim", done: "done" }

describe("onboarding checklist parity (Effect UI)", () => {
	Arr.forEach(CHECKLIST_STATES, (state) => {
		it(`${state.name}: the Effect UI pill holds it`, async () => {
			await expect(await componentHtml(Probe, { state: state.name }, Layer.empty)).toMatchFileSnapshot(
				`__parity__/checklist-${state.name}.html`,
			)
		})
	})
})
