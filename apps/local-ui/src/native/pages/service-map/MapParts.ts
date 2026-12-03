// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Local's service map canvas: the shared map with Local's empty state and detail panels, and the no-edges notice. */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { ServiceMapLoading } from "@maple/views/kit/service-map/MapLoading"
import { ServiceMapView } from "@maple/views/kit/service-map/ServiceMapView"
import { ServicePanel } from "@maple/views/kit/service-map/ServicePanel"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { DB_NODE_PREFIX, parseDbNodeId } from "@maple/views/service-map/graph/service-map-utils"
import * as ServiceMap from "@maple/views/service-map/map/service-map"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { String as Str } from "effect"
import { hrefFor } from "../../../route"
import { type NativePageProps, presenceOf, rangeOf } from "../../context"
import { LocalSignalEmptyState } from "../../kit/SignalEmptyState"
import type { LocalServiceMapData } from "./data"
import { DatabasePanel } from "./DbPanel"
import { durationSecondsOf, LocalServiceMapMessage } from "./def"

type H = Html.H<LocalServiceMapMessage>

const toMap = (message: ServiceMap.Message) => LocalServiceMapMessage.GotMapMessage({ message })

const serviceHref =
	(range: string) =>
	(serviceName: string): string =>
		hrefFor(`/services/${encodeURIComponent(serviceName)}`, new URLSearchParams({ range }))

/** Span scope: most services never own a trace's root span. */
const tracesHref = (serviceName: string, range: string): string =>
	hrefFor("/traces", new URLSearchParams({ scope: "spans", service: serviceName, range }))

/** A database node gets its panel, anything else the service panel. */
const detailPanel =
	(h: H, data: LocalServiceMapData, map: ServiceMap.Model, props: NativePageProps) =>
	(selectedId: string) => {
		const durationSeconds = durationSecondsOf(props)
		const range = rangeOf(props.context)
		if (Str.startsWith(DB_NODE_PREFIX)(selectedId))
			return DatabasePanel(h, {
				...parseDbNodeId(selectedId),
				data,
				durationSeconds,
				serviceHref: serviceHref(range),
				onClose: toMap(ServiceMap.Message.ClickedCloseDetail()),
			})
		return ServicePanel(h, {
			serviceId: selectedId,
			map,
			overviews: data.overviews,
			edges: data.edges,
			dbEdges: data.dbEdges,
			platform: data.platforms.get(selectedId),
			durationSeconds,
			serviceHref: serviceHref(range),
			tracesHref: tracesHref(selectedId, range),
			toMapMessage: toMap,
		})
	}

export const MapCanvas = (
	h: H,
	data: LocalServiceMapData,
	map: ServiceMap.Model | undefined,
	props: NativePageProps,
) => {
	if (map === undefined) return ServiceMapLoading(h)
	return ServiceMapView(h, {
		model: map,
		onMessage: toMap,
		emptyState: LocalSignalEmptyState(h, {
			signal: "traces",
			noun: "services",
			range: rangeOf(props.context),
			onWidenRange: LocalServiceMapMessage.ClickedWidenRange(),
			presence: presenceOf(props.context, "traces"),
			nowMs: props.context.presenceNowMs,
			timeZone: props.context.timeFormat.timeZone,
			guide: { id: "service-map-empty", endpoint: props.context.env.otlpEndpoint },
		}),
		detailPanel: detailPanel(h, data, map, props),
	})
}

/** Services are on the map but none called another; say what draws an edge. */
export const NoEdgesNotice = (h: H) => {
	const strong = (text: string) => Typography(h, { weight: "medium", tone: "foreground" }).children(text)
	return HStack(h, {
		gap: "2",
		align: "start",
		className: cn(
			"shrink-0 border-b bg-surface-faint px-4 py-2",
			typographyClass({ size: "xs", tone: "muted" }),
		),
	}).children(
		Icon(h, "CircleInfoIcon", { size: 14, className: "mt-px shrink-0" }),
		h.p.children(
			"No service-to-service calls in this window. An edge appears when a",
			" ",
			strong("Client"),
			" (or Producer) span in one service has a ",
			strong("Server"),
			" (or Consumer) child span in another, so both services need tracing and must propagate trace context between them. Database calls show up from client spans that carry",
			" ",
			InlineCode(h, { variant: "chip" }).children("db.system.name"),
			".",
		),
	)
}
