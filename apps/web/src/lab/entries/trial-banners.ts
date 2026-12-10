// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { labMount, nativeLab } from "../native-lab"
import { TrialBannersLab } from "../shell-pieces-lab"

// `/lab/trial-banners`: every no-card trial banner over fixtures, one under the other: a signal
// at its cap, the trial's last days, a cap coming up, and the trial ended.

export const lab = nativeLab("Trial banners", () => labMount("trial-banners", TrialBannersLab, {}))
