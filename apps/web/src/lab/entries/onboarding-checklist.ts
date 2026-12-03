// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { labMount, nativeLab } from "../native-lab"
import { OnboardingChecklistLab } from "../shell-pieces-lab"

// `/lab/onboarding-checklist`: the top bar's credits pill, its one-time pointer and the panel in each
// state (`native/shell/checklist-fixtures`). Nothing is claimed.

export const lab = nativeLab("Onboarding checklist", () =>
	labMount("onboarding-checklist", OnboardingChecklistLab, {}),
)
