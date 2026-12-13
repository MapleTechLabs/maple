// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "effect/ui"
import type { NativePageContext } from "../context"
import { defineNativePage } from "../island"
import { serviceDetailPageSpec } from "../pages/service-detail"
import type { DetailAnswers } from "../pages/service-detail/detail-fixture-states"
import { serviceDetailIslandLayers } from "../pages/service-detail/fixtures"
import { ServiceDetailPageNoDeps } from "../pages/service-detail/ServiceDetailPage"
import type { Search } from "../pages/service-detail/state"
import { AppRoute } from "../route"
import { nativeShellLab } from "./native-shell-lab"

/** The page on `answers` at `nowMs`, its route `search`, in the lab's shell; `context` overrides the shell's. */
export const serviceLabPage = (
	serviceName: string,
	search: Search,
	answers: DetailAnswers,
	nowMs: number,
	context: Partial<NativePageContext> = {},
) =>
	defineNativePage(
		"ServiceDetail",
		ServiceDetailPageNoDeps.pipe(Component.provide(serviceDetailIslandLayers(answers, nowMs))),
		{
			...serviceDetailPageSpec,
			props: (_route, envelope) => ({
				serviceName,
				search,
				...envelope,
				context: { ...envelope.context, ...context },
			}),
		},
	)

export { AppRoute, nativeShellLab }
