// Builds Foldkit /settings models for the baselines, while the Foldkit page still renders.
import { OrgId } from "@maple/domain"
import { BillingCustomer } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { foldkitHtml } from "@maple/views/parity/render"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Result, Schema, String as Str } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/settings/message"
import type { Model } from "../../../../page/settings/model"
import { init, routeChanged, update } from "../../../../page/settings/update"
import { view } from "../../../../page/settings/view"

export const BASELINE_CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_parity"),
	pinnedNamespace: null,
	timeZone: "UTC",
}
export const BASELINE_NOW = Date.UTC(2026, 10, 20, 12, 0, 0)

export type Search = Model["search"]

export const pageHtml = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view,
			viewInputs: { context: BASELINE_CONTEXT },
			toParentMessage: (m) => m,
		}),
	).then(Str.replaceAll(' data-starting-style=""', ""))

export const steps = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (current, message) => update(current, message, BASELINE_CONTEXT).model)

export const entered = (search: Search = {}) => init({ _tag: "Settings", search }, BASELINE_CONTEXT).model

export const navigated = (model: Model, search: Search) =>
	routeChanged(model, { _tag: "Settings", search }, BASELINE_CONTEXT).model

export type SessionSeed = Readonly<{
	grants: ReadonlyArray<Policy.Permission>
	userId?: string | null
	hasAiAutoTriage?: boolean
	hasDataSources?: boolean
}>

export const sessionAnswered = (seed: SessionSeed) =>
	Message.CompletedFetchSession({
		result: Result.succeed({
			grants: seed.grants,
			userId: seed.userId ?? "user_viewer",
			hasAiAutoTriage: seed.hasAiAutoTriage ?? true,
			hasDataSources: seed.hasDataSources ?? true,
		}),
	})

export const sessionFailed = Message.CompletedFetchSession({
	result: Result.fail(toLoadFailure(new Error("The API is down"))),
})

export const customerAnswered = (customer = new BillingCustomer({ id: "org_parity", subscriptions: [] })) =>
	Message.CompletedFetchCustomer({ result: Result.succeed(customer) })

/** Entered at `search`, the clock read, the session and the customer answered. */
export const settled = (search: Search, seed: SessionSeed) =>
	steps(entered(search), [
		Message.ReadClock({ nowMs: BASELINE_NOW }),
		sessionAnswered(seed),
		customerAnswered(),
	])

export const ADMIN = Policy.grantsOf(["org:admin"])
export const MEMBER = Policy.grantsOf(["org:member"])
