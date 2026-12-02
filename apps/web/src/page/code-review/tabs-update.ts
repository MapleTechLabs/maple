import { Command, Update } from "foldkit"
import type { AppRoute } from "../../route"
import type { PageContext, PageReturn } from "../contract"
import type * as CiTab from "./ci/model"
import * as Ci from "./ci/update"
import type { Carried } from "./kit/frame-update"
import { breadcrumbsOf } from "./kit/layout"
import { emptyRetained } from "./kit/retained"
import { Message, type Model, type Tab } from "./tabs"

type Return = PageReturn<Model, Message>

export type CodeReviewRoute = Extract<AppRoute, { readonly _tag: "CodeReviewCi" }>

/** Puts the CI tab's step back into the page: its Model in `tab`, its Messages wrapped. */
const lift = (model: Omit<Model, "tab">, result: PageReturn<CiTab.Model, CiTab.Message>): Return =>
	Update.withOutMessage(
		{
			model: { ...model, tab: { _tag: "Ci", model: result.model } satisfies Tab },
			commands: Command.mapMessages(result.commands ?? [], (message) =>
				Message.GotCiMessage({ message }),
			),
		},
		result.outMessage,
	)

export const init = (route: CodeReviewRoute, context: PageContext): Return => {
	const carried: Carried = { retained: emptyRetained, nowMs: 0 }
	return lift({ retained: emptyRetained, nowMs: 0 }, Ci.init(route, context, carried))
}

export const routeChanged = (model: Model, route: CodeReviewRoute, context: PageContext): Return =>
	lift(model, Ci.routeChanged(model.tab.model, route, context))

export const contextChanged = (model: Model, context: PageContext): Return =>
	lift(model, Ci.contextChanged(model.tab.model, context))

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		GotCiMessage: ({ message: inner }) => lift(model, Ci.update(model.tab.model, inner, context)),
	})

export const breadcrumbs = (_model: Model) => breadcrumbsOf("ci")
