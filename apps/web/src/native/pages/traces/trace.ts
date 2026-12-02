// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Option } from "effect"
import { defineNativePage, type NativePageSpec } from "../../island"
import { decodeTraceId } from "./trace-route"
import { TracePage, TracePageProps } from "./TracePage"
import { preloadQuery } from "../../queries/define"
import { ReadSpanHierarchy } from "../../queries/traces"

/** The island spec, shared with the shell lab, which mounts the page on fixtures under it. */
export const tracePageSpec: NativePageSpec<"Trace", TracePageProps> = {
	routes: ["Trace"],
	// One instance per trace; `spanId`, `view` and `t` arrive as props.
	key: (route) => route.traceId,
	props: (route, envelope) => ({ traceId: route.traceId, search: route.search, ...envelope }),
	propsSchema: TracePageProps,
	breadcrumbs: [{ label: "Traces", href: "/traces" }, { label: "Loading…" }],
	// A trace link warms its span hierarchy, the read the page shows first.
	preload: (route, envelope) =>
		Option.match(decodeTraceId(route.traceId), {
			onNone: () => [],
			onSome: (traceId) => [
				preloadQuery(ReadSpanHierarchy, {
					orgId: envelope.context.orgId,
					traceId,
					timestamp: route.search.t,
				}),
			],
		}),
}

/** `/traces/$traceId`. */
export const page = defineNativePage("TraceDetail", TracePage, tracePageSpec)
