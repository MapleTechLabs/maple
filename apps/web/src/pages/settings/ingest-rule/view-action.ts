// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import {
	IngestParseSource,
	IngestRuleDetector,
	IngestRuleRedactMethod,
	IngestRuleScope,
	IngestTimestampFormat,
} from "@maple/domain/ingest-rules"
import { Checkbox, labelId } from "@maple/views/kit/Checkbox"
import { STEP_LABELS, StepKind, type StepDraft } from "./form"
import { IngestRuleMessage as Message } from "./model"
import { DETECTOR_LABELS } from "./summary"
import { clause, type H, select, type V } from "./view-form"
import { vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr } from "effect"
import { BorderedBox } from "@maple/views/kit/BorderedBox"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { Input } from "@maple/views/kit/Input"
import { InputGroup, InputGroupAddon, InputGroupInput, InputGroupText } from "@maple/views/kit/InputGroup"
import { Label } from "@maple/views/kit/Label"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"

// The "then ..." half of the sentence: drop with a keep share, redact, or parse logs.

const SCOPE_LABELS = {
	attributes: "Attributes",
	resource: "Resource attributes",
	events: "Span events",
	body: "Log body",
} satisfies Record<IngestRuleScope, string>

const METHOD_LABELS = {
	mask: "Mask",
	hash: "Hash",
	remove: "Remove",
} satisfies Record<IngestRuleRedactMethod, string>

const fieldLabel = (h: H, id: string, text: string) => Label(h).attr("for", id).children(text)

const checkboxRow = (h: H, id: string, isChecked: boolean, text: string, onToggle: Message) =>
	Label(h, { className: "flex items-center gap-2 text-sm font-normal" })
		.id(labelId(id))
		.key(id)
		.children(Checkbox(h, { id: `${id}-root`, inputId: id, isChecked, onToggle }), text)

const dropControls = (h: H, v: V) => [
	VStack(h, { gap: "1.5", className: "max-w-56" }).children(
		fieldLabel(h, "ingest-rule-keep", "Keep a sample"),
		InputGroup(h).children(
			InputGroupInput(h, { id: "ingest-rule-keep" })
				.attr("inputmode", "numeric")
				.value(v.draft.keepPercent)
				.on("input", ({ value }) => Message.ChangedText({ part: "keepPercent", value })),
			InputGroupAddon(h, { align: "inline-end" }).children(InputGroupText(h).children("%")),
		),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"0 drops every match. Sampling follows the trace id, so traces stay whole.",
		),
	),
]

const redactControls = (h: H, v: V) => {
	const draft = v.draft
	return [
		VStack(h, { gap: "1.5" }).children(
			fieldLabel(h, "ingest-rule-keys", "Keys"),
			Input(h, { id: "ingest-rule-keys" })
				.attr("placeholder", "*password*, http.request.header.authorization")
				.value(draft.keys)
				.on("input", ({ value }) => Message.ChangedText({ part: "keys", value })),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Comma-separated. The whole value is replaced. * matches any characters.",
			),
		),
		h.fieldset
			.class(vstackClass({ gap: "2" }))
			.children(
				h.legend.class("mb-1 text-sm font-medium").children("Detect"),
				h.div
					.class("grid gap-2 sm:grid-cols-2")
					.children(
						Arr.map(IngestRuleDetector.literals, (detector) =>
							checkboxRow(
								h,
								`ingest-rule-detector-${detector}`,
								draft.detectors.includes(detector),
								DETECTOR_LABELS[detector],
								Message.ToggledDetector({ detector }),
							),
						),
					),
			),
		VStack(h, { gap: "1.5" }).children(
			fieldLabel(h, "ingest-rule-patterns", "Custom patterns"),
			Textarea(h, { id: "ingest-rule-patterns", size: "sm", controlClassName: "font-mono" })
				.attr("placeholder", "ORD-[0-9]+")
				.value(draft.patterns)
				.on("input", ({ value }) => Message.ChangedText({ part: "patterns", value })),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"One regex per line. Only the matched text is replaced.",
			),
		),
		h.fieldset
			.class(vstackClass({ gap: "2" }))
			.children(
				h.legend.class("mb-1 text-sm font-medium").children("Look in"),
				h.div
					.class("grid gap-2 sm:grid-cols-2")
					.children(
						Arr.map(IngestRuleScope.literals, (scope) =>
							checkboxRow(
								h,
								`ingest-rule-scope-${scope}`,
								draft.scopes.includes(scope),
								SCOPE_LABELS[scope],
								Message.ToggledScope({ scope }),
							),
						),
					),
			),
		VStack(h, { gap: "1.5" }).children(
			Typography(h, { size: "sm", weight: "medium" }).children("Replace with"),
			SegmentedSelect(h, {
				size: "sm",
				ariaLabel: "Redaction method",
				value: draft.method,
				onChange: (method) => Message.PickedMethod({ method }),
				options: Arr.map(IngestRuleRedactMethod.literals, (method) => ({
					value: method,
					label: METHOD_LABELS[method],
				})),
			}),
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				draft.method === "mask"
					? "Key matches become [REDACTED]; detector matches become [REDACTED:email] and the like."
					: draft.method === "hash"
						? "Writes hash:<hex16>, a keyed hash that is the same for the same value."
						: "Deletes attributes matched by key. Detector and pattern matches are masked.",
			),
		),
	]
}

const SOURCE_LABELS = { body: "Body", attribute: "Attribute" } satisfies Record<IngestParseSource, string>

const FORMAT_LABELS = {
	rfc3339: "RFC 3339 / ISO 8601",
	unix_s: "Unix seconds",
	unix_ms: "Unix milliseconds",
	unix_us: "Unix microseconds",
	unix_ns: "Unix nanoseconds",
	common_log: "Common log (10/Oct/2000:13:55:36 -0700)",
} satisfies Record<IngestTimestampFormat, string>

const STEP_HINTS = {
	json: "Flattens a JSON object into attributes with dotted keys (http.status).",
	regex: "Named groups become attributes: (?<status>[0-9]+). Group names use letters, digits and _; a prefix like http. gives dotted keys.",
	grok: "%{PATTERN:field} or %{PATTERN:field:int}. Library: INT, NUMBER, WORD, NOTSPACE, DATA, GREEDYDATA, QS, IP, HOSTNAME, URIPATHPARAM, UUID, LOGLEVEL, TIMESTAMP_ISO8601, HTTPDATE, COMBINEDAPACHELOG.",
	severity: "A level name (warn, ERROR, notice) or a number from 1 to 24 sets the log severity.",
	timestamp: "Sets the log timestamp.",
} satisfies Record<StepKind, string>

const isStepKind = (value: string): value is StepKind => Arr.some(StepKind.literals, (kind) => kind === value)
const isFormat = (value: string): value is IngestTimestampFormat =>
	Arr.some(IngestTimestampFormat.literals, (format) => format === value)

const stepId = (step: StepDraft, part: string) => `ingest-rule-step-${step.id}-${part}`

const stepHeader = (h: H, step: StepDraft, index: number, count: number) =>
	HStack(h, { gap: "2", justify: "between" }).children(
		HStack(h, { gap: "2" }).children(
			Typography(h, {
				size: "xs",
				tone: "muted",
				numeric: true,
				className: "w-4 text-center",
			}).children(String(Num.increment(index))),
			select(h, {
				id: stepId(step, "kind"),
				label: `Step ${Num.increment(index)} kind`,
				value: step.kind,
				size: "sm",
				entries: Arr.map(StepKind.literals, (kind) => ({ value: kind, label: STEP_LABELS[kind] })),
				onChange: (value) =>
					Message.ChangedStepKind({ id: step.id, kind: isStepKind(value) ? value : step.kind }),
			}),
		),
		HStack(h, { gap: "0.5" }).children(
			IconButton(h, { label: `Move step ${Num.increment(index)} up`, isDisabled: index === 0 }, [
				Icon(h, "ArrowUpIcon"),
			]).on("click", Message.MovedStep({ id: step.id, by: -1 })),
			IconButton(
				h,
				{
					label: `Move step ${Num.increment(index)} down`,
					isDisabled: index === Num.decrement(count),
				},
				[Icon(h, "ArrowDownIcon")],
			).on("click", Message.MovedStep({ id: step.id, by: 1 })),
			IconButton(h, { label: `Remove step ${Num.increment(index)}` }, [Icon(h, "XmarkIcon")]).on(
				"click",
				Message.RemovedStep({ id: step.id }),
			),
		),
	)

/** A small mono input with its name as a leading addon, so it needs no label above it. */
const namedInput = (
	h: H,
	options: Readonly<{
		id: string
		name: string
		ariaLabel: string
		value: string
		placeholder: string
		onInput: (value: string) => Message
	}>,
) =>
	InputGroup(h, { className: "w-56" }).children(
		InputGroupAddon(h).children(InputGroupText(h).children(options.name)),
		InputGroupInput(h, { id: options.id, size: "sm", controlClassName: "font-mono" })
			.attrs({ "aria-label": options.ariaLabel, placeholder: options.placeholder })
			.value(options.value)
			.on("input", ({ value }) => options.onInput(value)),
	)

// Where the step reads, then what it writes: one wrapping row of same-height controls.
const stepOptions = (h: H, step: StepDraft, label: string) =>
	HStack(h, { gap: "2", wrap: true }).children(
		SegmentedSelect(h, {
			size: "sm",
			ariaLabel: `${label} reads from`,
			value: step.source,
			onChange: (source) => Message.ChangedStepSource({ id: step.id, source }),
			options: Arr.map(IngestParseSource.literals, (source) => ({
				value: source,
				label: SOURCE_LABELS[source],
			})),
		}),
		step.source === "attribute"
			? [
					namedInput(h, {
						id: stepId(step, "key"),
						name: "key",
						ariaLabel: `${label} attribute key`,
						value: step.key,
						placeholder: "message",
						onInput: (value) => Message.ChangedStepText({ id: step.id, part: "key", value }),
					}),
				]
			: [],
		step.kind === "timestamp"
			? [
					select(h, {
						id: stepId(step, "format"),
						label: `${label} timestamp format`,
						value: step.format,
						size: "sm",
						entries: Arr.map(IngestTimestampFormat.literals, (format) => ({
							value: format,
							label: FORMAT_LABELS[format],
						})),
						onChange: (value) =>
							Message.ChangedStepFormat({
								id: step.id,
								format: isFormat(value) ? value : step.format,
							}),
					}),
				]
			: [],
		step.kind === "json" || step.kind === "regex" || step.kind === "grok"
			? [
					namedInput(h, {
						id: stepId(step, "prefix"),
						name: "prefix",
						ariaLabel: `${label} key prefix`,
						value: step.prefix,
						placeholder: "optional",
						onInput: (value) => Message.ChangedStepText({ id: step.id, part: "prefix", value }),
					}),
				]
			: [],
	)

const stepFields = (h: H, step: StepDraft, label: string) => [
	stepOptions(h, step, label),
	...(step.kind === "regex" || step.kind === "grok"
		? [
				Textarea(h, { id: stepId(step, "pattern"), size: "sm", controlClassName: "font-mono" })
					.attrs({
						"aria-label": `${label} ${step.kind === "grok" ? "grok pattern" : "regex"}`,
						placeholder:
							step.kind === "grok"
								? "%{IP:client.address} %{WORD:method} %{NOTSPACE:path}"
								: "^(?<method>[A-Z]+) (?<path>[^ ]+) (?<status>[0-9]{3})",
					})
					.value(step.pattern)
					.on("input", ({ value }) =>
						Message.ChangedStepText({ id: step.id, part: "pattern", value }),
					),
			]
		: []),
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children(STEP_HINTS[step.kind]),
]

const parseControls = (h: H, v: V) => {
	const steps = v.draft.steps
	return [
		...(steps.length === 0
			? [
					Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
						"No steps yet. Add one to say how to parse.",
					),
				]
			: []),
		h.ol
			.class(vstackClass({ gap: "2" }))
			.attr("aria-label", "Steps")
			.children(
				Arr.map(steps, (step, index) =>
					h.li
						.key(String(step.id))
						.children(
							BorderedBox(h, { overflow: "hidden", card: true, className: "p-3" }).children(
								VStack(h, { gap: "2.5" }).children(
									stepHeader(h, step, index, steps.length),
									VStack(h, { gap: "2", className: "pl-6" }).children(
										stepFields(h, step, `Step ${Num.increment(index)}`),
									),
								),
							),
						),
				),
			),
		HStack(h, { gap: "1.5", wrap: true }).children(
			Arr.map(StepKind.literals, (kind) =>
				Button(h, { variant: "outline", size: "sm" }, [
					Icon(h, "PlusIcon", {}).attr("data-icon", "inline-start"),
					STEP_LABELS[kind],
				]).on("click", Message.AddedStep({ kind })),
			),
		),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Steps run in order after drop and redact rules, so they read redacted text. A failed step keeps the log and sets maple.parse.error.",
		),
	]
}

export const actionClause = (h: H, v: V) =>
	clause(h, "Then", [
		SegmentedSelect(h, {
			size: "sm",
			ariaLabel: "Action",
			value: v.draft.actionType,
			onChange: (actionType) => Message.PickedAction({ actionType }),
			options: [
				{ value: "drop", label: "Drop" },
				{ value: "redact", label: "Redact" },
				{ value: "parse", label: "Parse", isDisabled: !v.draft.signals.includes("logs") },
			],
			className: "self-start",
		}),
		...(v.draft.actionType === "drop"
			? dropControls(h, v)
			: v.draft.actionType === "parse"
				? parseControls(h, v)
				: redactControls(h, v)),
	])
