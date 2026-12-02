// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Settings -> Data sources: the list, then a kind picker, a form or one source in its place. */
import type { Html } from "@effect/ui/html"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { VStack } from "@maple/views/kit/Stack"
import { Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import { type DsCtx, DataSourcesTabMessage as Msg, sourceById, sourcesOf } from "./model"
import { detailView } from "./view-detail"
import { formView } from "./view-form"
import { listView, pickKindView } from "./view-list"
import type { Inputs } from "./view-parts"

type H = Html.H<Msg>

const Loading = (h: H) =>
	VStack(h, { gap: "3" }).children(
		Skeleton(h, { className: "h-6 w-48" }),
		Skeleton(h, { className: "h-40 w-full" }),
	)

const listOrState = (h: H, ctx: DsCtx, inputs: Inputs) => {
	const sources = sourcesOf(ctx.queries)
	if (sources !== null) return listView(h, sources, inputs)
	const result = ctx.queries.sources
	return AsyncResult.isFailure(result)
		? ErrorState(h, {
				failure: Option.getOrThrow(AsyncResult.error(result)),
				title: "Could not load data sources",
			})
		: Loading(h)
}

export const dataSourcesTabView = (h: H, ctx: DsCtx) => {
	const inputs: Inputs = {
		canManage: ctx.props.canManage,
		nowMs: ctx.props.nowMs,
		timeZone: ctx.props.timeZone,
	}
	const screen = ctx.props.screen
	switch (screen._tag) {
		case "PickKind":
			return pickKindView(h)
		case "Form":
			return formView(h, ctx, screen.kind, screen.editing)
		case "Detail":
			return Option.match(sourceById(ctx.queries, screen.id), {
				onNone: () => listOrState(h, ctx, inputs),
				onSome: (source) => detailView(h, ctx, source, inputs),
			})
		case "List":
			return listOrState(h, ctx, inputs)
	}
}
