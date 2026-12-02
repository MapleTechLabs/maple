import { Mount } from "foldkit"
import { whileLive } from "../../../lib/virtualizer"
import { Message } from "./model"
import { virtualize } from "../../waterfall/virtualize"

// The Foldkit trace submodels, for the timeline and worst-case labs that still run them; native code uses `kit/traces`. Goes with them.

type WindowMessage = typeof Message.ChangedVirtualWindow.Type

export const VirtualizeWaterfall = /* @__PURE__ */ Mount.defineStream("VirtualizeWaterfall", {
	messages: [Message.ChangedVirtualWindow],
	execute: ({ element, viewStateChanges }) =>
		whileLive(element, viewStateChanges, (scroller) =>
			virtualize<WindowMessage>(scroller, Message.ChangedVirtualWindow),
		),
})
