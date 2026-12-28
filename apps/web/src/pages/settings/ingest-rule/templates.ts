import { fromV2IngestRuleAction, type V2IngestRule } from "@maple/domain/http/v2"
import type { IngestRuleCondition } from "@maple/domain/ingest-rules"
import { type ConditionDraft, type Draft, defaultStep, emptyDraft, joinList, stepDraftOf } from "./form"
import { Number as Num, Array as Arr } from "effect"

// The empty state's starting points, and the draft an existing rule fills.

export const TEMPLATE_IDS = [
	"redact-pii",
	"drop-debug-logs",
	"drop-health-checks",
	"hash-user-ids",
	"parse-json-logs",
] as const
export type TemplateId = (typeof TEMPLATE_IDS)[number]

export const isTemplateId = (value: string): value is TemplateId =>
	Arr.some(TEMPLATE_IDS, (id) => id === value)

const condition = (
	id: number,
	partial: Omit<ConditionDraft, "id" | "key" | "value" | "values"> & Partial<ConditionDraft>,
) => ({
	id,
	key: "",
	value: "",
	values: "",
	...partial,
})

export const TEMPLATES = {
	"redact-pii": {
		label: "Redact emails and card numbers",
		draft: {
			...emptyDraft,
			name: "Redact emails and card numbers",
			signals: ["traces", "logs"],
			actionType: "redact",
			detectors: ["email", "credit_card"],
			scopes: ["attributes", "events", "body"],
		},
	},
	"drop-debug-logs": {
		label: "Drop debug logs",
		draft: {
			...emptyDraft,
			name: "Drop debug logs",
			signals: ["logs"],
			conditions: [condition(1, { field: "severity", op: "lt", value: "info" })],
			nextConditionId: 2,
		},
	},
	"drop-health-checks": {
		label: "Drop health-check spans",
		draft: {
			...emptyDraft,
			name: "Drop health-check spans",
			signals: ["traces"],
			conditions: [
				condition(1, {
					field: "name",
					op: "regex",
					value: "(?i)(?:^|[^a-z])(?:healthz?|health[-_]?checks?|readyz|livez)(?:[^a-z]|$)",
				}),
				condition(2, { field: "span_kind", op: "in", values: "server" }),
			],
			nextConditionId: 3,
		},
	},
	"hash-user-ids": {
		label: "Hash user identifiers",
		draft: {
			...emptyDraft,
			name: "Hash user identifiers",
			signals: ["traces", "logs"],
			actionType: "redact",
			keys: "user.id, enduser.id, user.email",
			scopes: ["attributes"],
			method: "hash",
		},
	},
	"parse-json-logs": {
		label: "Parse JSON logs",
		draft: {
			...emptyDraft,
			name: "Parse JSON logs",
			signals: ["logs"],
			conditions: [condition(1, { field: "body", op: "regex", value: "^\\s*\\{" })],
			nextConditionId: 2,
			actionType: "parse",
			steps: [defaultStep(1, "json"), defaultStep(2, "severity")],
			nextStepId: 3,
		},
	},
} satisfies Record<TemplateId, { readonly label: string; readonly draft: Draft }>

const conditionDraft = (rule: IngestRuleCondition, index: number): ConditionDraft => ({
	id: Num.increment(index),
	field: rule.field,
	key: rule.key ?? "",
	op: rule.op,
	value: rule.value ?? "",
	values: joinList(rule.values ?? []),
})

export const draftFromRule = (rule: V2IngestRule): Draft => {
	const action = fromV2IngestRuleAction(rule.action)
	return {
		...emptyDraft,
		name: rule.name,
		enabled: rule.enabled,
		signals: rule.signals,
		conditions: Arr.map(rule.conditions, conditionDraft),
		nextConditionId: Num.increment(rule.conditions.length),
		...(action._tag === "drop"
			? { actionType: "drop", keepPercent: String(action.keepPercent) }
			: action._tag === "parse"
				? {
						actionType: "parse",
						steps: Arr.map(action.steps, (step, index) =>
							stepDraftOf(step, Num.increment(index)),
						),
						nextStepId: Num.increment(action.steps.length),
					}
				: {
						actionType: "redact",
						keys: joinList(action.keys),
						detectors: action.detectors,
						patterns: Arr.join(action.patterns, "\n"),
						scopes: action.scopes,
						method: action.method,
					}),
	}
}
