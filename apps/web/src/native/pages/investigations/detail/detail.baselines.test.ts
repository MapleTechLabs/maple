// Baselines: the Foldkit investigation page's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import type { V2Investigation } from "@maple/domain/http/v2"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Option } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it, vi } from "vitest"
import { VERDICT_LAB_CASES } from "../../../../lab/verdict-fixture"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/investigations/detail/message"
import type { Model } from "../../../../page/investigations/detail/model"
import { init, update } from "../../../../page/investigations/detail/update"
import { view } from "../../../../page/investigations/detail/view"
import { AppRoute } from "../../../../route"
import type { InvestigationSearch } from "../../../../route/search"

// The verdict fixture stamps its running cases from the wall clock as it loads: pin the clock first.
vi.hoisted(() => vi.useFakeTimers({ now: Date.parse("2026-10-01T12:00:00.000Z"), toFake: ["Date"] }))

const context: PageContext = { orgId: OrgId.make("org_parity"), pinnedNamespace: null, timeZone: "UTC" }
const NOW = Date.parse("2026-10-01T12:00:00.000Z")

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

const caseOf = (key: string): V2Investigation =>
	Option.getOrThrow(Arr.findFirst(VERDICT_LAB_CASES, (entry) => entry.key === key)).investigation

const DIAGNOSED = caseOf("diagnosed")

const entered = (id: string, search: typeof InvestigationSearch.Type = {}) =>
	run(init(AppRoute.Investigation({ id, search }), context).model, [Message.ReadClock({ nowMs: NOW })])

const synced = (investigation: V2Investigation, search: typeof InvestigationSearch.Type = {}) =>
	run(entered(investigation.id, search), [
		Message.SyncedInvestigation({
			orgId: context.orgId,
			id: investigation.id,
			attempt: 0,
			sync: { _tag: "Ready", investigation },
		}),
	])

const syncedAs = (tag: "Missing" | "Failed") =>
	run(entered(DIAGNOSED.id), [
		Message.SyncedInvestigation({
			orgId: context.orgId,
			id: DIAGNOSED.id,
			attempt: 0,
			sync: { _tag: tag },
		}),
	])

type Case = readonly [string, Model, ("trial" | undefined)?]

const STATES: ReadonlyArray<Case> = [
	["loading", entered(DIAGNOSED.id)],
	["missing", syncedAs("Missing")],
	["failed", syncedAs("Failed")],
	...Arr.map(VERDICT_LAB_CASES, (entry): Case => [`case-${entry.key}`, synced(entry.investigation)]),
	["evidence", synced(DIAGNOSED, { tab: "evidence" })],
	["chat", synced(DIAGNOSED, { tab: "chat" })],
	["transcript", synced(DIAGNOSED, { tab: "transcript" })],
	["action-open", synced(DIAGNOSED, { action: 0 })],
	["card-gate", synced(DIAGNOSED), "trial"],
	["resolving", { ...synced(DIAGNOSED), busy: "resolve" }],
	["restarting", { ...synced(caseOf("failed")), busy: "restart" }],
]

describe("Foldkit investigation page baselines", () => {
	it.each(Arr.map(STATES, ([name, model, gate]) => [name, { model, gate }] as const))(
		"%s",
		async (name, { model, gate }) => {
			await expect(await html(model, gate)).toMatchFileSnapshot(`__parity__/${name}.html`)
		},
	)
})
