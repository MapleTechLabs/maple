// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { KitForms } from "../../kit/native-forms"
import { labMount, nativeLab } from "../../native-lab"

// `/lab/kit/forms`.

export const lab = nativeLab("Kit: forms", () => labMount("kit-forms", KitForms, {}))
