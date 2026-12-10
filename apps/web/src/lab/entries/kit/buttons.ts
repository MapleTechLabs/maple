// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { KitButtons } from "../../kit/native-buttons"
import { labMount, nativeLab } from "../../native-lab"

// `/lab/kit/buttons`.

export const lab = nativeLab("Kit: buttons", () => labMount("kit-buttons", KitButtons, {}))
