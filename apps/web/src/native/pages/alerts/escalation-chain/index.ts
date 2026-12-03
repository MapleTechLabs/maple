// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { defineNativePage, type NativePageSpec } from "../../../island"
import { CHAIN_BREADCRUMBS, EscalationChainProps } from "./def"
import { EscalationChainPage } from "./EscalationChainPage"

type ChainRoutes = "AlertsEscalationChainNew" | "AlertsEscalationChain"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const escalationChainPageSpec: NativePageSpec<ChainRoutes, EscalationChainProps> = {
	routes: ["AlertsEscalationChainNew", "AlertsEscalationChain"],
	// One instance per chain, or the new one.
	key: (route) => (route._tag === "AlertsEscalationChain" ? route.chainId : "new"),
	propsSchema: EscalationChainProps,
	props: (route, envelope) => ({
		chainId: route._tag === "AlertsEscalationChain" ? route.chainId : null,
		...envelope,
	}),
	breadcrumbs: CHAIN_BREADCRUMBS,
}

/** `/alerts/escalation-chains/new` and `/alerts/escalation-chains/:chainId`. */
export const page = defineNativePage("AlertsEscalationChain", EscalationChainPage, escalationChainPageSpec)
