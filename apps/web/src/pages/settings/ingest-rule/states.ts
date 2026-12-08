/** The ingest rule editor's states, as the answers and edits both page versions were drawn from. */
import type { V2IngestRule } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { addedCondition, addedStep, changedStepKind, mapStep, pickAction, toggled } from "./edit"
import type { IngestRuleAnswers } from "./fixtures"
import {
	ACCESS_LOGS,
	DROP_DEBUG,
	DROP_LEGACY,
	estimateFor,
	JSON_LOGS,
	parseSamples,
	REDACT_EMAILS,
	RULE_LOGS,
	SAMPLE_HEALTH,
	statsFor,
} from "./fixture-rules"
import type { Draft } from "./form"
import type { IngestRuleModel } from "./model"
import { previewSignalFor } from "./model"
import type { LogSample } from "./preview"

export const ORG = "org_lab"
export const ADMIN = Policy.grantsOf(["org:admin"])
export const MEMBER = Policy.grantsOf(["org:member"])
export const ANALYST = Policy.grantsOf(["org:analyst"])
export const ENGINEER = Policy.grantsOf(["org:engineer"])
export const DOWN = toLoadFailure(new Error("down"))

/** An edit of the starting draft, as the page makes it: the preview follows the signals. */
export const edit =
	(change: (draft: Draft) => Draft, rest: Partial<IngestRuleModel> = {}) =>
	(draft: Draft): Partial<IngestRuleModel> => {
		const next = change(draft)
		return {
			draft: next,
			previewSignal: previewSignalFor(next.signals, previewSignalFor(draft.signals, "logs")),
			...rest,
		}
	}

const named = (name: string) => (draft: Draft) => ({ ...draft, name })

/** A saved rule with every read answered, as `/lab/ingest-rules` shows it. */
export const savedRule = (
	rule: V2IngestRule,
	fields: Partial<IngestRuleAnswers> = {},
): IngestRuleAnswers => ({
	ruleId: rule.id,
	grants: ADMIN,
	rule: { ok: rule },
	samples: () => ({ ok: RULE_LOGS }),
	impact: (window) => ({ ok: statsFor(window === "7d" ? 168 : 24) }),
	estimate: (payload) => ({ ok: estimateFor(payload) }),
	...fields,
})

/** A new drop rule from its template, its preview and count answered. */
export const newDrop = (fields: Partial<IngestRuleAnswers> = {}): IngestRuleAnswers => ({
	search: { template: "drop-debug-logs" },
	grants: ADMIN,
	samples: () => ({ ok: RULE_LOGS }),
	estimate: (payload) => ({ ok: estimateFor(payload) }),
	...fields,
})

/** A new parse rule over fixture logs, as `/lab/ingest-rule` shows it: no count answered. */
export const newParse = (
	logs: ReadonlyArray<LogSample>,
	fields: Partial<IngestRuleAnswers> = {},
): IngestRuleAnswers => ({
	search: { template: "parse-json-logs" },
	grants: ENGINEER,
	samples: (signal) => ({ ok: parseSamples(logs, signal) }),
	...fields,
})

const PARSE_GROK = newParse(ACCESS_LOGS, {
	search: {},
	seed: edit((draft) =>
		mapStep(
			changedStepKind(pickAction(named("Parse edge access logs")(draft), "parse"), 1, "grok"),
			1,
			(step) => ({
				...step,
				pattern: "%{COMBINEDAPACHELOG}",
			}),
		),
	),
})

const PARSE_STEPS = newParse(JSON_LOGS, {
	seed: edit((draft) => mapStep(addedStep(draft, "timestamp"), 3, (step) => ({ ...step, key: "ts" }))),
})

const RULE = savedRule(DROP_DEBUG)
const NEW_BLANK: IngestRuleAnswers = { grants: ADMIN }
const newBlank = (change: (draft: Draft) => Draft): IngestRuleAnswers => ({
	...NEW_BLANK,
	seed: edit(change),
})

export const INGEST_RULE_STATES: ReadonlyArray<readonly [string, IngestRuleAnswers]> = [
	["rule", RULE],
	["rule-sampled", savedRule(SAMPLE_HEALTH)],
	["rule-redact", savedRule(REDACT_EMAILS)],
	["rule-empty", savedRule(DROP_LEGACY)],
	["rule-week", savedRule(DROP_DEBUG, { seed: () => ({ impactWindow: "7d" }) })],
	["new-drop", newDrop()],
	["new-sampled", newDrop({ seed: edit((draft) => ({ ...draft, keepPercent: "10" })) })],
	["parse-json", newParse(JSON_LOGS)],
	["parse-grok", PARSE_GROK],
	["parse-steps", PARSE_STEPS],
	["loading", { ruleId: DROP_DEBUG.id }],
	["new-loading", {}],
	["failed", { ruleId: DROP_DEBUG.id, grants: ADMIN, rule: { failed: DOWN } }],
	["bad-id", { ruleId: "not-a-rule", grants: ADMIN }],
	["member", { ...RULE, grants: MEMBER }],
	["analyst", { ...RULE, grants: ANALYST }],
	["session-unknown", { ...RULE, grants: undefined }],
	["edited", { ...RULE, seed: edit(named("Drop chatty debug logs")) }],
	["invalid-name", { ...RULE, seed: edit(named("")) }],
	["saving", { ...RULE, seed: edit(named("Renamed"), { isSaving: true }) }],
	["save-failed", { ...RULE, seed: edit(named("Renamed"), { saveFailure: DOWN }) }],
	["new-blank", NEW_BLANK],
	["new-condition", newBlank(addedCondition)],
	["new-redact", newBlank((draft) => pickAction(draft, "redact"))],
	["new-parse", newBlank((draft) => pickAction(draft, "parse"))],
	["new-parse-step", newBlank((draft) => addedStep(pickAction(draft, "parse"), "regex"))],
	["new-logs-off", newBlank((draft) => ({ ...draft, signals: toggled(draft.signals, "logs") }))],
	["new-disabled", newBlank((draft) => ({ ...draft, enabled: !draft.enabled }))],
	["new-member", { grants: MEMBER }],
	["new-template", { search: { template: "drop-debug-logs" }, grants: ADMIN }],
]
