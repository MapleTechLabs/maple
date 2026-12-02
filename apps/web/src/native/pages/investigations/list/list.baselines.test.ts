// Baselines: the Foldkit investigations list's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/investigations/list/message"
import type { Model } from "../../../../page/investigations/list/model"
import { init, update } from "../../../../page/investigations/list/update"
import { view } from "../../../../page/investigations/list/view"
import type { InvestigationsSearch } from "../../../../route/search"
import { LIST_NOW, LIST_ROWS, listInvestigation, listPage, PAUSED_BUDGET } from "./fixture-wire"

const context: PageContext = { orgId: OrgId.make("org_parity"), pinnedNamespace: null, timeZone: "UTC" }

type Search = typeof InvestigationsSearch.Type

const html = (model: Model, gate?: "trial") =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view,
			viewInputs: { context: gate === undefined ? context : { ...context, aiCardGate: gate } },
			toParentMessage: (m) => m,
		}),
	)

const run = (model: Model, messages: ReadonlyArray<Message>): Model =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const entered = (search: Search = {}) => init({ search }, context).model
const DOWN = toLoadFailure(new Error("The API is down"))

/** Entered on `search`, the clock read and the first page answered with `rows`. */
const loaded = (
	search: Search = {},
	rows = LIST_ROWS,
	nextCursor: string | null = null,
	extra: ReadonlyArray<Message> = [],
): Model => {
	const model = entered(search)
	return run(model, [
		Message.ReadClock({ nowMs: LIST_NOW }),
		Message.CompletedFetchFirstPage({
			key: model.firstPage.key ?? "",
			result: Result.succeed(listPage(rows, nextCursor)),
		}),
		...extra,
	])
}

const budget = (model: Model) =>
	Message.CompletedFetchBudget({ key: model.budget.key ?? "", result: Result.succeed(PAUSED_BUDGET) })
const presence = (status: "absent" | "present") =>
	Message.CompletedLoadSignalPresence({
		result: Result.succeed({ traces: { status, lastSeenMs: status === "present" ? LIST_NOW : null } }),
	})
const grants = (roles: Parameters<typeof Policy.grantsOf>[0]) =>
	Message.CompletedReadGrants({ orgId: context.orgId, grants: Policy.grantsOf(roles) })

const ONLY_HISTORY = [Arr.getUnsafe(LIST_ROWS, 2), Arr.getUnsafe(LIST_ROWS, 3)]
const MANY = Arr.map(Arr.range(1, 9), (n) => listInvestigation(n, n * 7, { status: "diagnosed" }))

type Case = readonly [string, Model, ("trial" | undefined)?]

const STATES: ReadonlyArray<Case> = [
	["loading", entered()],
	[
		"failed",
		run(entered(), [
			Message.CompletedFetchFirstPage({
				key: entered().firstPage.key ?? "",
				result: Result.fail(DOWN),
			}),
		]),
	],
	["first-run", loaded({}, [], null, [presence("present")])],
	["first-run-no-traces", loaded({}, [], null, [presence("absent")])],
	["first-run-card-gate", loaded({}, [], null, [presence("present")]), "trial"],
	["first-run-analyst", run(loaded({}, []), [grants(["org:analyst"])])],
	["active", loaded()],
	["history", loaded({ view: "history" })],
	["active-empty", loaded({}, ONLY_HISTORY)],
	["filtered-empty", loaded({ kind: "anomaly" })],
	["kind-question", loaded({ kind: "question" })],
	["searched", loaded({ q: "checkout" })],
	["sorted-severity", loaded({ sort: "severity" })],
	["sorted-oldest", loaded({ dir: "asc" })],
	["has-more", loaded({}, MANY, "cursor-2")],
	["loading-more", run(loaded({}, MANY, "cursor-2"), [Message.ClickedLoadMore()])],
	["focused", run(loaded(), [Message.PressedListKey({ key: "j" })])],
	["typed", run(loaded(), [Message.ChangedSubject({ value: "Why is checkout slow?" })])],
	[
		"creating",
		run(loaded(), [
			Message.ChangedSubject({ value: "Why is checkout slow?" }),
			Message.SubmittedSubject(),
		]),
	],
	["budget-paused", run(loaded(), [budget(entered())])],
	[
		"budget-paused-member",
		{ ...run(loaded(), [budget(entered())]), grants: Policy.grantsOf(["org:member"]) },
	],
	["analyst", run(loaded(), [grants(["org:analyst"])])],
	["card-gate", loaded(), "trial"],
	["search-draft", run(loaded(), [Message.ChangedSearchDraft({ value: "pay" })])],
]

describe("Foldkit investigations list baselines", () => {
	it.each(Arr.map(STATES, ([name, model, gate]) => [name, { model, gate }] as const))(
		"%s",
		async (name, { model, gate }) => {
			await expect(await html(model, gate)).toMatchFileSnapshot(`__parity__/${name}.html`)
		},
	)
})
