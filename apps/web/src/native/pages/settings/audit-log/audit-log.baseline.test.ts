// Baselines: the Foldkit /settings Audit log tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"
import type * as AuditModel from "../../../../page/settings/audit-log/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const Popover = await import("@maple/views/ui/popover")
const { Message: AuditMessage } = await import("../../../../page/settings/audit-log/model")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, pageHtml, settled, steps } = await import("../page/baseline-support")
const { AUDIT_ENTRIES, AUDIT_MEMBERS } = await import("../../../../lab/audit-log-fixture")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")
const { linkedSearchOf } = await import("./fixture-audit")

type Search = Parameters<typeof settled>[0]
const audit = (message: typeof AuditMessage.Type) => Message.GotAuditLogMessage({ message })

const tabOf = (model: Model): AuditModel.Model => {
	if (model.tab?._tag !== "AuditLog") throw new Error("not on the audit log")
	return model.tab.model
}

const patched = (model: Model, patch: (tab: AuditModel.Model) => Partial<AuditModel.Model>): Model =>
	model.tab?._tag === "AuditLog"
		? { ...model, tab: { _tag: "AuditLog", model: { ...model.tab.model, ...patch(model.tab.model) } } }
		: model

const MEMBERS = audit(AuditMessage.CompletedFetchMembers({ members: [...AUDIT_MEMBERS] }))

/** The first page answered for the tab's own request. */
const answered = (
	model: Model,
	page: { data: typeof AUDIT_ENTRIES; has_more: boolean; next_cursor: string | null },
) =>
	steps(model, [
		audit(
			AuditMessage.CompletedFetchPage({
				request: tabOf(model).request,
				resolvedSince: null,
				result: Result.succeed(page),
			}),
		),
	])

const at = (search: Search = {}) =>
	steps(settled({ tab: "audit-log", ...search }, { grants: ADMIN }), [MEMBERS])
const loadedAt = (search: Search = {}, hasMore = false) =>
	answered(at(search), {
		data: AUDIT_ENTRIES,
		has_more: hasMore,
		next_cursor: hasMore ? "cursor_2" : null,
	})
const loaded = loadedAt()
const FIRST = AUDIT_ENTRIES[0]?.id ?? ""

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at()],
	[
		"failed",
		steps(at(), [
			audit(
				AuditMessage.CompletedFetchPage({
					request: tabOf(at()).request,
					resolvedSince: null,
					result: Result.fail(toLoadFailure(new Error("The API is down"))),
				}),
			),
		]),
	],
	["empty", answered(at(), { data: [], has_more: false, next_cursor: null })],
	["empty-filtered", answered(at({ outcome: "denied" }), { data: [], has_more: false, next_cursor: null })],
	["loaded", loaded],
	["has-more", loadedAt({}, true)],
	["loading-more", steps(loadedAt({}, true), [audit(AuditMessage.ClickedLoadMore())])],
	["refreshing", steps(loaded, [audit(AuditMessage.ClickedRefresh())])],
	["expanded", steps(loaded, [audit(AuditMessage.ToggledEntry({ id: FIRST }))])],
	[
		"filtered",
		loadedAt({
			outcome: "denied",
			actor_type: "user",
			actor: AUDIT_MEMBERS[0].value,
			range: "24h",
			resource_type: "api_key",
		}),
	],
	["access", loadedAt({ kind: "access" })],
	["linked-entry", loadedAt(linkedSearchOf(AUDIT_ENTRIES[1]!))],
	["lookup-typed", steps(loaded, [audit(AuditMessage.ChangedLookup({ value: "req_abc" }))])],
	[
		"lookup-unknown",
		steps(loaded, [
			audit(AuditMessage.ChangedLookup({ value: "nonsense" })),
			audit(AuditMessage.SubmittedLookup()),
		]),
	],
	["date-open", patched(loaded, (tab) => ({ dateRange: Popover.open(tab.dateRange).model }))],
]

describe("Foldkit /settings Audit log baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
