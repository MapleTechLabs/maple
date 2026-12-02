import { encodeJson } from "@maple/views/data/request-key"
import type { Resources } from "../platform/resources"
import { Schema } from "effect"
import { Command, type Update } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import { AppRoute } from "../route"
import type { Html, HtmlBuilder } from "foldkit/html"
import type { Lane } from "../data/lanes"
import type { PageContext, PageOutMessage } from "./contract"
import { NativeIslandMessage, NativeIslandModel, refreshNativePage, updateNativePage } from "../native/island"
import {
	nativePageOf,
	NativeLogsPage,
	NativeQueryPage,
	NativeSessionsPage,
	NativeSessionDetailPage,
	NativeErrorsPage,
	NativeMetricsPage,
	NativeMetricDetailPage,
	NativeServicesPage,
	NativeServiceDetailPage,
	NativeTracesPage,
	NativeTraceDetailPage,
	NativeServiceMapPage,
} from "../native/pages"
import type { PageViewInputs } from "./kit/inputs"

// Every page: its Model in the root, its Messages lifted, one entry per route.

/** Before the first route resolves, the page slot holds this. */
export const PlaceholderPage = Schema.TaggedStruct("PlaceholderPage", { route: Schema.String })
export type PlaceholderPage = typeof PlaceholderPage.Type

export const placeholder = (route: string): PlaceholderPage => ({ _tag: "PlaceholderPage", route })

export const PageModel = Schema.Union([NativeIslandModel, PlaceholderPage])
export type PageModel = typeof PageModel.Type

export const PageMessage = defineMessageUnion({
	GotNativeMessage: { message: NativeIslandMessage },
})
export type PageMessage = typeof PageMessage.Type

export type PageReturn = Update.ReturnWithOutMessage<PageModel, PageMessage, PageOutMessage, Resources>

/** The page instance survives while this is unchanged; a search change arrives as `locationChanged`. */
export const pageKeyOf = (route: AppRoute): string => encodeJson(route)

const lift = <M>(
	result: Readonly<{
		model: PageModel
		commands?: ReadonlyArray<Command.Command<M, never, Resources>>
		outMessage?: PageOutMessage
	}>,
	toMessage: (message: M) => PageMessage,
): PageReturn => ({
	model: result.model,
	commands: Command.mapMessages(result.commands ?? [], toMessage),
	...(result.outMessage !== undefined && { outMessage: result.outMessage }),
})

const toNative = (message: NativeIslandMessage) => PageMessage.GotNativeMessage({ message })

export const initPage = (route: AppRoute, _context: PageContext): PageReturn =>
	AppRoute.match<PageReturn>(route, {
		Traces: () => lift(NativeTracesPage.init("traces"), toNative),
		TraceDetail: ({ traceId }) => lift(NativeTraceDetailPage.init(traceId), toNative),
		Logs: () => lift(NativeLogsPage.init("logs"), toNative),
		Metrics: () => lift(NativeMetricsPage.init("metrics"), toNative),
		MetricDetail: ({ metricName }) => lift(NativeMetricDetailPage.init(metricName), toNative),
		Services: () => lift(NativeServicesPage.init("services"), toNative),
		ServiceDetail: ({ serviceName }) => lift(NativeServiceDetailPage.init(serviceName), toNative),
		ServiceMap: () => lift(NativeServiceMapPage.init("service-map"), toNative),
		Errors: () => lift(NativeErrorsPage.init("errors"), toNative),
		Sessions: () => lift(NativeSessionsPage.init("sessions"), toNative),
		SessionDetail: ({ sessionId }) => lift(NativeSessionDetailPage.init(sessionId), toNative),
		Query: () => lift(NativeQueryPage.init("query"), toNative),
	})

/** A page's Message reaches it only while it is the open page (a late answer for another is dropped). */
export const updatePage = (page: PageModel, message: PageMessage, _context: PageContext): PageReturn => {
	const unchanged: PageReturn = { model: page }
	return PageMessage.match<PageReturn>(message, {
		GotNativeMessage: ({ message: m }) =>
			page._tag === "NativePage" ? lift(updateNativePage(page, m), toNative) : unchanged,
	})
}

/** The notice's Try again: the open page's own refresh, where it has one. */
export const refreshPage = (page: PageModel, _context: PageContext): PageReturn => {
	if (page._tag === "NativePage") return lift(refreshNativePage(page), toNative)
	return { model: page }
}

/** The open page sees a new fragment (filters, range, selection) as new props: nothing to do here. */
export const locationChanged = (page: PageModel, _context: PageContext): PageReturn => ({ model: page })

/** Native pages own their reads (queries), so the root has no request lanes to stop. */
export const lanesOf = (_page: PageModel): ReadonlyArray<Lane> => []

/** The open page as a Submodel view; its Messages arrive lifted into `PageMessage`. */
export const viewPage = <P>(
	h: HtmlBuilder<P>,
	page: PageModel,
	viewInputs: PageViewInputs,
	toParent: (message: PageMessage) => P,
): Html => {
	const slot = <M>(slotId: string, toPage: (message: M) => PageMessage) => ({
		slotId,
		viewInputs,
		toParentMessage: (message: M) => toParent(toPage(message)),
	})
	if (page._tag === "NativePage") {
		const native = nativePageOf(page.pageId)
		return native._tag === "None"
			? h.div([], [])
			: h.submodel({
					...slot(`page:native:${page.pageId}`, toNative),
					model: page,
					view: native.value.view,
				})
	}
	return h.div([], [])
}
