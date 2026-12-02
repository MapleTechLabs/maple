// Baselines: the Foldkit ingest rule editor's HTML per state, written while it still renders.
import { OrgId } from "@maple/domain"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { foldkitHtml } from "@maple/views/parity/render"
import { Array as Arr, Result } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { describe, expect, it } from "vitest"
import * as RulesLab from "../../../../lab/ingest-rules-lab"
import * as ParseLab from "../../../../lab/ingest-rule-lab"
import type { PageContext } from "../../../../page/contract"
import { Message } from "../../../../page/settings/ingest-rule/message"
import type { Model } from "../../../../page/settings/ingest-rule/model"
import { init, update } from "../../../../page/settings/ingest-rule/update"
import { view } from "../../../../page/settings/ingest-rule/view"

// The labs' own context: their models were filled for `org_lab`.
const context: PageContext = { orgId: OrgId.make("org_lab"), pinnedNamespace: null, timeZone: "UTC" }

const html = (model: Model) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: { context }, toParentMessage: (m) => m }),
	)

const run = (model: Model, messages: ReadonlyArray<Message>): Model =>
	Arr.reduce(messages, model, (current, message) => update(current, message, context).model)

const ADMIN = Policy.grantsOf(["org:admin"])
const MEMBER = Policy.grantsOf(["org:member"])
const DOWN = toLoadFailure(new Error("down"))
const session = (grants: ReadonlyArray<Policy.Permission>) =>
	Message.CompletedFetchSession({ orgId: "org_lab", grants })

const rules = (state: typeof RulesLab.LabState.Type) => RulesLab.init({ state }).model.editor
const parse = (state: typeof ParseLab.LabState.Type) => ParseLab.init({ state }).model.page

const RULE = rules("rule")
const NEW_DROP = rules("new-drop")
const newBlank = run(init({ _tag: "IngestRuleNew", search: {} }, context).model, [session(ADMIN)])

type Case = readonly [string, Model]

const STATES: ReadonlyArray<Case> = [
	["rule", RULE],
	["rule-sampled", rules("rule-sampled")],
	["rule-redact", rules("rule-redact")],
	["rule-empty", rules("rule-empty")],
	["rule-week", rules("rule-week")],
	["new-drop", NEW_DROP],
	["new-sampled", rules("new-sampled")],
	["parse-json", parse("parse-json")],
	["parse-grok", parse("parse-grok")],
	["parse-steps", parse("parse-steps")],
	["loading", init({ _tag: "IngestRule", ruleId: RULE.editingId ?? "" }, context).model],
	["new-loading", init({ _tag: "IngestRuleNew", search: {} }, context).model],
	[
		"failed",
		run(init({ _tag: "IngestRule", ruleId: RULE.editingId ?? "" }, context).model, [
			session(ADMIN),
			Message.CompletedFetchExisting({ result: Result.fail(DOWN) }),
		]),
	],
	["bad-id", run(init({ _tag: "IngestRule", ruleId: "not-a-rule" }, context).model, [session(ADMIN)])],
	["member", run(RULE, [session(MEMBER)])],
	["analyst", run(RULE, [session(Policy.grantsOf(["org:analyst"]))])],
	["session-unknown", { ...RULE, grants: [], isSessionLoaded: false }],
	["edited", run(RULE, [Message.ChangedText({ part: "name", value: "Drop chatty debug logs" })])],
	["invalid-name", run(RULE, [Message.ChangedText({ part: "name", value: "" })])],
	["saving", { ...run(RULE, [Message.ChangedText({ part: "name", value: "Renamed" })]), isSaving: true }],
	[
		"save-failed",
		{ ...run(RULE, [Message.ChangedText({ part: "name", value: "Renamed" })]), saveFailure: DOWN },
	],
	["new-blank", newBlank],
	["new-condition", run(newBlank, [Message.AddedCondition()])],
	["new-redact", run(newBlank, [Message.PickedAction({ actionType: "redact" })])],
	["new-parse", run(newBlank, [Message.PickedAction({ actionType: "parse" })])],
	[
		"new-parse-step",
		run(newBlank, [Message.PickedAction({ actionType: "parse" }), Message.AddedStep({ kind: "regex" })]),
	],
	["new-logs-off", run(newBlank, [Message.ToggledSignal({ signal: "logs" })])],
	["new-disabled", run(newBlank, [Message.ToggledEnabled()])],
	["new-member", run(init({ _tag: "IngestRuleNew", search: {} }, context).model, [session(MEMBER)])],
	[
		"new-template",
		run(init({ _tag: "IngestRuleNew", search: { template: "drop-debug-logs" } }, context).model, [
			session(ADMIN),
		]),
	],
]

describe("Foldkit ingest rule editor baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await html(model)).toMatchFileSnapshot(`__parity__/${name}.html`)
	})
})
