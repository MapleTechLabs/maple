// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { KitDisplay } from "../../kit/native-display"
import { labMount, nativeLab } from "../../native-lab"

// `/lab/kit/display`.

export const lab = nativeLab("Kit: display", () => labMount("kit-display", KitDisplay, {}))
