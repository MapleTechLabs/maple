/**
 * `/replays/$sessionId`: one instance per session. The recording loader and the player stay on the
 * page's own Model (`update.ts`); its reads are Commands that answer into it.
 */
import { Component, Subscription } from "effect/ui"
import { Html } from "effect/ui/html"
import { encodeJson } from "@maple/views/data/request-key"
import { Duration, Schema, Stream } from "effect"
import { pollTicks } from "../../../data/poll"
import { ReplaySearch } from "../../../route/search"
import { reportBreadcrumbs } from "../../../chrome"
import { nativePageProps } from "../../../context"
import { replayDetailReadLayers } from "./commands"
import { ReplayDetailView, replayBreadcrumbs } from "./DetailView"
import { isAwaitingFrames } from "./derive"
import { ReplayDetailMessage as Msg } from "./messages"
import { Model } from "./model"
import { init, type Return, update } from "./update"

export const ReplayDetailProps = nativePageProps({ sessionId: Schema.String, search: ReplaySearch })
export type ReplayDetailProps = typeof ReplayDetailProps.Type

const LIVE_POLL = Duration.seconds(15)

const ReplayDetailDef = Html.component({
	name: "ReplayDetailPage",
	props: ReplayDetailProps,
	model: Model,
	message: Msg,
})

export const ReplayDetailPageNoDeps = ReplayDetailDef.make({
	init: ($) => {
		const next: Return = init({ sessionId: $.props.sessionId, search: $.props.search }, $.props.context)
		return $.set(next.model).run(...(next.commands ?? []))
	},
	update: ($, message) => {
		const next: Return = update($.model, message, $.props.context)
		return $.set(next.model).run(...(next.commands ?? []))
	},
	subscriptions: ($) => [
		Subscription.make("replay-route", encodeJson({ t: $.props.search.t, at: $.props.search.at }), () =>
			Stream.make(Msg.ReadRoute({ search: $.props.search })),
		),
		reportBreadcrumbs(replayBreadcrumbs($.model)),
		isAwaitingFrames($.model) &&
			Subscription.make("replay-live", true, () =>
				Stream.map(pollTicks(LIVE_POLL), () => Msg.TickedLivePoll()),
			),
	],
	view: (h, model) => ReplayDetailView(h, model, h.props.context.timeZone),
})

/** The page's view on a fixed Model, for the parity baselines. */
export const replayDetailProbe = (model: Model) =>
	ReplayDetailDef.make({
		init: () => model,
		update: ($) => $.model,
		view: (h, current) => ReplayDetailView(h, current, h.props.context.timeZone),
	})

export const ReplayDetailPage = ReplayDetailPageNoDeps.pipe(Component.provide([...replayDetailReadLayers]))
