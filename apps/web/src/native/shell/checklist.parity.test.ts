// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The Clerk top bar's reward pill and checklist popover, held to what the Foldkit shell draws
// (`shell/onboarding-checklist-view`): `__parity__/checklist-<state>.html`.
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitPopover from "@maple/views/ui/popover"
import { Array as Arr } from "effect"
import { describe, expect, it } from "vitest"
import * as Foldkit from "../../shell/onboarding-checklist"
import * as FoldkitView from "../../shell/onboarding-checklist-view"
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
