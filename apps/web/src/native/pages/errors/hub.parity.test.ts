// Baselines: the Foldkit errors hub's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result, Schema } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import { Message } from "../../../page/errors/hub/message"
import type { Model } from "../../../page/errors/hub/model"
import { init, update } from "../../../page/errors/hub/update"
import { view } from "../../../page/errors/hub/view"
import type { ErrorsSearch } from "../../../route/search"
import {
	HUB_ENVIRONMENTS,
	HUB_INVESTIGATIONS,
	HUB_ISSUES,
	HUB_NOW,
	HUB_ORG,
	HUB_SERVICE_COUNTS,
	HUB_SUMMARY,
	HUB_WINDOW,
	hubIssue,
	hubSpark,
	hubVolume,
	ISSUE_IDS,
	issuePage,
} from "./hub-fixture-wire"

const CONTEXT: PageContext = {
	orgId: Schema.decodeSync(OrgId)(HUB_ORG),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const FAILURE = toLoadFailure(new Error("The API is down"))

type Search = typeof ErrorsSearch.Type
type Step = (model: Model) => Model
const send =
	(toMessage: (model: Model) => Message): Step =>
	(model) =>
		update(model, toMessage(model), CONTEXT).model

const html = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({
			slotId: "page",
			model,
			view,
			viewInputs: { context: CONTEXT },
			toParentMessage: (m) => m,
		}),
	)

const run = (search: Search, steps: ReadonlyArray<Step>): Model =>
	Arr.reduce(steps, init({ search }, CONTEXT).model, (model, next) => next(model))

const ok = Result.succeed
const s = {
	window: () =>
		send(() => Message.CompletedResolveWindow({ window: HUB_WINDOW, nowMs: HUB_NOW, mode: "Load" })),
	rail: () => send(() => Message.MountedFilterRail()),
	presence: (status: "present" | "absent") =>
		send(() =>
			Message.CompletedLoadSignalPresence({ result: ok({ traces: { status, lastSeenMs: null } }) }),
		),
	summary: (failed = false) =>
		send((model) =>
			Message.CompletedFetchSummary({
				key: model.summary.key ?? "",
				result: failed ? Result.fail(FAILURE) : ok(HUB_SUMMARY),
			}),
		),
	counts: (failed = false, rows = HUB_SERVICE_COUNTS) =>
		send((model) =>
			Message.CompletedFetchServiceCounts({
				key: model.serviceCounts.key ?? "",
				result: failed ? Result.fail(FAILURE) : ok(rows),
			}),
		),
	envs: () =>
		send((model) =>
			Message.CompletedFetchEnvironments({
				key: model.environments.key ?? "",
				result: ok(HUB_ENVIRONMENTS),
			}),
		),
	investigations: () =>
		send((model) =>
			Message.CompletedFetchInvestigations({
				key: model.investigations.key ?? "",
				result: ok(HUB_INVESTIGATIONS),
			}),
		),
	ranking: (failed = false) =>
		send((model) =>
			Message.CompletedFetchRanking({
				key: model.ranking.key ?? "",
				result: failed
					? Result.fail(FAILURE)
					: ok(Arr.map(HUB_ISSUES, (issue) => issue.fingerprint_hash)),
			}),
		),
	page: (data = HUB_ISSUES, nextCursor: string | null = null, at = 0) =>
		send((model) =>
			Message.CompletedFetchPage({
				key: model.pages[at]?.page.key ?? "",
				result: ok(issuePage(data, nextCursor)),
			}),
		),
	pageFailed: (at = 0) =>
		send((model) =>
			Message.CompletedFetchPage({
				key: model.pages[at]?.page.key ?? "",
				result: Result.fail(FAILURE),
			}),
		),
	volume: (data = HUB_ISSUES) =>
		send((model) =>
			Message.CompletedFetchVolume({ key: model.volume.key ?? "", result: ok(hubVolume(data)) }),
		),
	spark: (data = HUB_ISSUES) =>
		send((model) =>
			Message.CompletedFetchSpark({ key: model.spark.key ?? "", result: ok(hubSpark(data)) }),
		),
	message: (message: Message) => send(() => message),
	grants:
		(grants: ReadonlyArray<Policy.Permission>): Step =>
		(model) => ({ ...model, grants }),
}

/** Entered, windowed, rail mounted, presence, summary, rail and investigations in. */
const settled = (presence: "present" | "absent" = "present"): ReadonlyArray<Step> => [
	s.window(),
	s.rail(),
	s.presence(presence),
	s.summary(),
	s.counts(),
	s.envs(),
	s.investigations(),
]

const loaded = (data = HUB_ISSUES, nextCursor: string | null = null): ReadonlyArray<Step> => [
	...settled(),
	s.page(data, nextCursor),
	s.volume(data),
	s.spark(data),
]

const ANALYST = Policy.grantsOf(["org:analyst"])
const CLOSED_ISSUE = hubIssue(0, { workflow_state: "done" })
const ALERT_ISSUE = hubIssue(0, { kind: "alert", fingerprint_hash: "alert:r1:g" })

/** Each state: its name, the URL's search and the steps from entry. */
export const HUB_STATES: ReadonlyArray<readonly [string, Search, ReadonlyArray<Step>]> = [
	["loading", {}, [s.window()]],
	["rail-loading", {}, [s.window(), s.rail(), s.presence("present")]],
	["loaded", {}, loaded()],
	["loaded-analyst", {}, [s.grants(ANALYST), ...loaded()]],
	["rows-without-volume", {}, [...settled(), s.page()]],
	[
		"summary-failed",
		{},
		[s.window(), s.rail(), s.presence("present"), s.summary(true), s.counts(), s.envs(), s.page()],
	],
	["rail-failed", {}, [s.window(), s.rail(), s.presence("present"), s.summary(), s.counts(true), s.page()]],
	[
		"rail-empty",
		{},
		[s.window(), s.rail(), s.presence("present"), s.summary(), s.counts(false, []), s.page([])],
	],
	["failed", {}, [...settled(), s.pageFailed()]],
	["ranking-failed", { sort: "volume" }, [...settled(), s.ranking(true)]],
	["sort-volume", { sort: "volume" }, [...settled(), s.ranking(), s.page(), s.volume(), s.spark()]],
	["sort-severity", { sort: "severity", view: "all" }, loaded()],
	["closed", { view: "closed" }, loaded([CLOSED_ISSUE])],
	["filtered", { service: "payment-svc", env: "production", regressed: true }, loaded()],
	["kinds", { kind: "alert" }, loaded([ALERT_ISSUE])],
	["paged-more", {}, loaded(HUB_ISSUES, "cursor_2")],
	["paging-loading", {}, [...loaded(HUB_ISSUES, "cursor_2"), s.message(Message.ClickedLoadMore())]],
	[
		"paging-failed",
		{},
		[...loaded(HUB_ISSUES, "cursor_2"), s.message(Message.ClickedLoadMore()), s.pageFailed(1)],
	],
	["empty-open", {}, [...settled(), s.page([])]],
	["empty-all", { view: "all" }, [...settled(), s.page([])]],
	["empty-closed", { view: "closed" }, [...settled(), s.page([])]],
	["empty-absent", {}, [...settled("absent"), s.page([])]],
	["empty-presence-loading", {}, [s.window(), s.rail(), s.summary(), s.counts(), s.page([])]],
	["empty-search", { q: "timeout" }, [...settled(), s.page([])]],
	["empty-search-all", { q: "timeout", view: "all" }, [...settled(), s.page([])]],
	["empty-severity", { severity: "critical" }, [...settled(), s.page([])]],
	["empty-sidebar", { service: "payment-svc" }, [...settled(), s.page([])]],
	["empty-sidebar-all", { service: "payment-svc", view: "all" }, [...settled(), s.page([])]],
	["empty-severity-sidebar", { service: "payment-svc", severity: "high" }, [...settled(), s.page([])]],
	["focused", {}, [...loaded(), s.message(Message.HoveredRow({ id: ISSUE_IDS[1] }))]],
	[
		"selected",
		{},
		[
			...loaded(),
			s.message(Message.ToggledRow({ id: ISSUE_IDS[0] })),
			s.message(Message.ToggledRow({ id: ISSUE_IDS[1] })),
		],
	],
	["selected-one", {}, [...loaded(), s.message(Message.ToggledRow({ id: ISSUE_IDS[2] }))]],
	["selected-all", {}, [...loaded(), s.message(Message.ToggledAllRows())]],
	["searching", {}, [...loaded(), s.message(Message.ChangedSearchDraft({ value: "time" }))]],
	["reloading", {}, [...loaded(), s.message(Message.ClickedReload())]],
	[
		"picker-severity",
		{},
		[...loaded(), s.message(Message.ClickedPickerTrigger({ id: ISSUE_IDS[0], kind: "severity" }))],
	],
	[
		"picker-state",
		{},
		[...loaded(), s.message(Message.ClickedPickerTrigger({ id: ISSUE_IDS[1], kind: "state" }))],
	],
]

describe("errors hub baselines", () => {
	it.each(HUB_STATES)("draws %s", async (name, search, steps) => {
		await expect(await html(run(search, steps))).toMatchFileSnapshot(`__parity__/hub-${name}.html`)
	})
})
