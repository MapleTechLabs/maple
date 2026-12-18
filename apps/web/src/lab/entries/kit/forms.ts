import { KitForms } from "../../kit/native-forms"
import { labMount, nativeLab } from "../../native-lab"

// `/lab/kit/forms`.

export const lab = nativeLab("Kit: forms", () => labMount("kit-forms", KitForms, {}))
