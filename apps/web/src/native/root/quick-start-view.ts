// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/quick-start` in the native root: `QuickStartPage` with its services provided here (it has slots,
 * so it takes none of its own), its app requests reported under the onboarding key.
 */
import { Component } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { appRequestsLayer } from "../app-requests"
import { AgentHandoffLayers } from "./quick-start-layers"
import { QuickStartPage } from "../pages/onboarding/quick-start/QuickStartPage"
import type { QuickStartProps } from "../pages/onboarding/quick-start/model"
import { RootMessage } from "./model"
import { pageChannelsLayer } from "./pages"
import { ONBOARDING_KEY } from "./onboarding-view"

const QuickStartScreen = Component.provide(QuickStartPage, [...AgentHandoffLayers, ...appRequestsLayer]).pipe(
	(provided) => Component.provide(provided, () => pageChannelsLayer(ONBOARDING_KEY)),
)

export const quickStartView = (h: Html.H<RootMessage>, key: string, props: QuickStartProps) =>
	QuickStartScreen(h, { key, props, slots: { account: h.text("") } })
