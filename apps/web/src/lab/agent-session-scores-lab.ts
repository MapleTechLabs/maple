import { AiEvaluationScore } from "@maple/domain/http"
import { Effect, Schema } from "effect"
import type { Update } from "foldkit"
import type { Html, HtmlBuilder } from "foldkit/html"
import { Message } from "../page/agent-sessions/session/message"
import { sessionScores } from "../page/agent-sessions/session/view-checks"
import { dashboardPage } from "../page/kit/dashboard-page"
import type { Resources } from "../platform/resources"
import { SESSION_SCORES } from "./agent-evals-fixture"

// `/lab/agent-session-scores`: a session's Scores group over the evals fixture. It moves onto the
// native session page when that route is ported.

export const Flags = Schema.Struct({})
export type Flags = typeof Flags.Type

export const flags: Effect.Effect<Flags> = Effect.succeed({})

export const Model = Schema.Struct({ scores: Schema.Array(AiEvaluationScore) })
export type Model = typeof Model.Type

/** The session page's messages: the group's links and toggles, which the lab drops. */
export { Message }

type Return = Update.Return<Model, Message, Resources>

export const init = (_flags: Flags): Return => ({ model: { scores: SESSION_SCORES } })

export const update = (model: Model, _message: Message): Return => ({ model })

export const breadcrumbs = () => [{ label: "Lab", href: "/lab" }, { label: "Session scores" }]

export const view = (model: Model, h: HtmlBuilder<Message>): Html =>
	dashboardPage(h, { title: "Session scores" }, [
		h.div([h.Class("max-w-3xl")], sessionScores(h, model.scores, undefined)),
	])
