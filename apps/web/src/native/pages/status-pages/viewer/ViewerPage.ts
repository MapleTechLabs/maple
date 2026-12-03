// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** `/status-pages/$pageId/view`: the page as visitors see it, for members; an internal page's only home. */
import type { StatusPagePublicSnapshot } from "@maple/domain/status-page"
import { pageTitle } from "@maple/status-page"
import { Command, Component, UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { LinkButton } from "@maple/views/kit/Button"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Effect, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import type { BreadcrumbEntry } from "../../../breadcrumb"
import { appRequestsLayer } from "../../../app-requests"
import { reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { DashboardPage } from "../../../kit/DashboardPage"
import { StatusPagesTag, ViewStatusPage } from "../../../queries/status-pages"
import { pageIdFromUrl, statusPageHref, statusPagesHref } from "../api"
import {
	previewDocument,
	PreviewScheme,
	PreviewState,
	PreviewWidth,
	simulateSnapshot,
} from "../preview-model"
import { PreviewControls, PreviewFrame } from "../preview-view"
import { StatusPageNotFound } from "../StatusPageNotFound"

export const ViewerProps = nativePageProps({ pageId: Schema.String })
type ViewerProps = typeof ViewerProps.Type

export const ViewerMessage = UiSchema.TaggedEnum({
	ClickedRetry: {},
	PickedPreviewState: { state: PreviewState },
	PickedPreviewWidth: { width: PreviewWidth },
	PickedPreviewScheme: { scheme: PreviewScheme },
})
export type ViewerMessage = typeof ViewerMessage.Type

export const ViewerModel = Schema.Struct({
	/** The preview's own switches, as in the editor's Live page; none changes the page. */
	previewState: PreviewState,
	previewWidth: PreviewWidth,
	previewScheme: PreviewScheme,
})
export type ViewerModel = typeof ViewerModel.Type

export const VIEWER_INITIAL: ViewerModel = {
	previewState: "live",
	previewWidth: "desktop",
	previewScheme: "light",
}

/** Try again: the page is read again. */
export class RetryViewer extends Command.Service<RetryViewer>()("statusPages/RetryViewer", {
	invalidates: () => [StatusPagesTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

const NOTE = {
	public: "Built from Maple's current data. Visitors read the published copy at its address.",
	password: "Built from Maple's current data. Visitors enter the page password to see it.",
	internal: "Only members of this organization can read this page.",
} as const

const EXAMPLE_NOTE = "Showing an example state. Visitors still see the live page."

const ViewerDef = Html.component({
	name: "StatusPageViewer",
	props: ViewerProps,
	model: ViewerModel,
	message: ViewerMessage,
	queries: {
		snapshot: {
			query: ViewStatusPage,
			// An id that is not a page id reads nothing: the page is not found.
			args: ({ props }: { readonly props: ViewerProps }) =>
				Option.match(pageIdFromUrl(props.pageId), {
					onNone: () => undefined,
					onSome: (pageId) => ({ orgId: props.context.orgId, pageId }),
				}),
		},
	},
})

type H = Html.H<ViewerMessage>
type Queries = Parameters<Parameters<typeof ViewerDef.view>[0]>[0]["queries"]

const breadcrumbsOf = (props: ViewerProps, snapshot: Queries["snapshot"]): ReadonlyArray<BreadcrumbEntry> => {
	const pageId = Option.getOrNull(pageIdFromUrl(props.pageId))
	return [
		{ label: "Status pages", href: statusPagesHref() },
		...(pageId === null || snapshot === undefined || !AsyncResult.isSuccess(snapshot)
			? []
			: [{ label: snapshot.value.page.name, href: statusPageHref(pageId) }, { label: "Preview" }]),
	]
}

/** The slim bar over the full-screen page: that it is a preview, its switches, the way back. */
const PreviewBar = (h: H, model: ViewerModel, snapshot: StatusPagePublicSnapshot, editorHref: string) =>
	HStack(h, {
		gap: "3",
		align: "center",
		justify: "between",
		wrap: true,
		className: "border-b px-4 py-2",
	}).children(
		// One note at a time, so the bar stays one line: an example state outranks who can read it.
		HStack(h, { gap: "2", align: "center", className: "min-w-0 flex-1" }).children(
			Badge(h, { variant: "muted" }).children("Preview"),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "truncate" }).children(
				model.previewState === "live" ? NOTE[snapshot.page.visibility] : EXAMPLE_NOTE,
			),
		),
		HStack(h, { gap: "2", align: "center", wrap: true }).children(
			PreviewControls(h, {
				state: model.previewState,
				width: model.previewWidth,
				scheme: snapshot.page.theme.appearance === "auto" ? model.previewScheme : null,
				onState: (state) => ViewerMessage.PickedPreviewState({ state }),
				onWidth: (width) => ViewerMessage.PickedPreviewWidth({ width }),
				onScheme: (scheme) => ViewerMessage.PickedPreviewScheme({ scheme }),
			}),
			LinkButton(h, { size: "sm", variant: "outline", href: editorHref }, [
				Icon(h, "XmarkIcon"),
				"Close preview",
			]),
		),
	)

/** The page fills the window over the shell (under its menus and toasts), as visitors see it. */
const FullScreen = (h: H, model: ViewerModel, snapshot: StatusPagePublicSnapshot, editorHref: string) =>
	VStack(h, { className: "fixed inset-0 z-45 overscroll-none bg-background" }).children(
		PreviewBar(h, model, snapshot, editorHref),
		PreviewFrame(h, {
			title: pageTitle(snapshot.page.name),
			document: previewDocument({
				snapshot: simulateSnapshot(snapshot, model.previewState, model.previewScheme),
				nowMs: snapshot.generatedAt,
				isSelectable: false,
				publicUrl: null,
				opensLinks: true,
			}),
			opensLinks: true,
			width: model.previewWidth,
			className: "min-h-0 flex-1 rounded-none border-0",
		}),
	)

const failed = (h: H, rawPageId: string, failure: LoadFailure) =>
	DashboardPage(h, {}, [
		failure.code === "status_page_not_found"
			? StatusPageNotFound(h, rawPageId)
			: ErrorState(h, {
					failure,
					title: "Couldn't load the status page",
					onRetry: ViewerMessage.ClickedRetry(),
					className: "py-12",
				}),
	])

const viewerImpl = {
	update: {
		ClickedRetry: ($) => $.run(RetryViewer.make({})),
		PickedPreviewState: ($, { state }) => $.evolve({ previewState: state }),
		PickedPreviewWidth: ($, { width }) => $.evolve({ previewWidth: width }),
		PickedPreviewScheme: ($, { scheme }) => $.evolve({ previewScheme: scheme }),
	},
	subscriptions: ($) => [reportBreadcrumbs(breadcrumbsOf($.props, $.queries.snapshot))],
	/** Loading, not found and failures stay in the dashboard; the loaded page goes full screen. */
	view: (h, model) =>
		Option.match(pageIdFromUrl(h.props.pageId), {
			onNone: () => DashboardPage(h, {}, [StatusPageNotFound(h, h.props.pageId)]),
			onSome: (pageId) =>
				AsyncResult.matchWithError(h.queries.snapshot, {
					onInitial: () => DashboardPage(h, {}, [Skeleton(h, { className: "h-[640px] w-full" })]),
					onError: (failure) => failed(h, h.props.pageId, failure),
					onDefect: (defect) => failed(h, h.props.pageId, toLoadFailure(defect)),
					onSuccess: ({ value }) => FullScreen(h, model, value, statusPageHref(pageId)),
				}),
		}),
} satisfies Omit<Parameters<typeof ViewerDef.make>[0], "init">

export const ViewerPageNoDeps = ViewerDef.make({ ...viewerImpl, init: () => VIEWER_INITIAL })

/** The page entered with its preview switches already moved, for parity tests and the lab. */
export const seededViewerPage = (seed: Partial<ViewerModel>) =>
	ViewerDef.make({ ...viewerImpl, init: () => ({ ...VIEWER_INITIAL, ...seed }) })

export const ViewerPage = ViewerPageNoDeps.pipe(
	Component.provide([ViewStatusPage.layer, RetryViewer.layer, ...appRequestsLayer]),
)
