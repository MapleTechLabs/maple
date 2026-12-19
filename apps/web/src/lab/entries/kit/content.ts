import { KitContent } from "../../kit/native-content"
import { labMount, nativeLab } from "../../native-lab"

// `/lab/kit/content`.

export const lab = nativeLab("Kit: content", () => labMount("kit-content", KitContent, {}))
