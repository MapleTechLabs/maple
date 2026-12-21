import { Schema } from "effect"
import { AppTooltip } from "@maple/views/kit/AppTooltip"
import { makeIsland } from "../../effect-island/island"

// All trace examples on the page share one document-level tooltip listener.
export const TooltipHost = makeIsland({ component: AppTooltip, Props: Schema.Struct({}) })
