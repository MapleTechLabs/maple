import { KitButtons } from "../../kit/native-buttons"
import { labMount, nativeLab } from "../../native-lab"

// `/lab/kit/buttons`.

export const lab = nativeLab("Kit: buttons", () => labMount("kit-buttons", KitButtons, {}))
