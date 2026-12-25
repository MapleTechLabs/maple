/** The inspector's form for each node kind. Every control edits the node in place. */
import {
	type AlertFlowCondition,
	type AlertFlowGatherItem,
	type AlertFlowGateCondition,
	AlertFlowNodeId,
	type AlertFlowNode,
	type AlertFlowNodeOf,
} from "@maple/domain/alert-flows"
import {
	AlertDestinationId,
	AlertRuleId,
	EscalationChainId,
	StatusPageComponentId,
	StatusPageId,
} from "@maple/domain/http"
import type { V2EscalationChain } from "@maple/domain/http/v2"
import type { View } from "effect/ui"
import { Button } from "@maple/views/kit/Button"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { selectGroup, selectOption } from "@maple/views/kit/SelectControl"
import { RemovableChip } from "@maple/views/kit/RemovableChip"
import { MultiSegmentedSelect, SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { SwitchControl } from "@maple/views/kit/Switch"
import { Textarea } from "@maple/views/kit/Textarea"
import { Typography } from "@maple/views/kit/Typography"
import {
	type AlertDestinationRow,
	type AlertRuleRow,
	rowToAlertDestinationDocument,
} from "@maple/web-data/collections/alerts"
import { Number as Num, Array as Arr, Option, Schema, String as Str } from "effect"
import type { StatusPageTarget } from "../../model/flows/data"
import { chainRefs, destinationRefs, ruleRefs } from "../../model/flows/editor-derive"
import { isUnset, UNSET_COMPONENT, UNSET_DESTINATION } from "../../model/flows/graph"
import { ProviderLogo } from "../../../../kit/ProviderLogo"
import { FlowEditorMessage as Msg } from "./messages"
import type { FailedList } from "./model"
import {
	Captioned,
	ConditionRow,
	type FieldModel,
	fieldId,
	type H,
	Labelled,
	RemoveButton,
	SelectInput,
	TextInput,
	typed,
	WholeInput,
} from "./view-fields"

/** What the forms read: the typed text and errors, and the lists the pickers offer. */
export type FieldsView = Readonly<{
	model: FieldModel
	rules: ReadonlyArray<AlertRuleRow> | null
	/** The rules sync gave up: the picker says so instead of loading for good. */
	isRulesUnavailable: boolean
	destinations: ReadonlyArray<AlertDestinationRow> | null
	isDestinationsUnavailable: boolean
	chains: ReadonlyArray<V2EscalationChain> | null
	statusPages: ReadonlyArray<StatusPageTarget> | null
	failedLists: ReadonlyArray<FailedList>
}>

type Fields = ReadonlyArray<View.Content<Msg> | false>

/** The first `path_N` no path uses: a removed path's id is never handed out twice. */
const nextPathId = (paths: ReadonlyArray<{ readonly id: string }>): string => {
	const taken = new Set(Arr.map(paths, (path) => path.id))
	const free = Arr.findFirst(Arr.range(1, Num.increment(paths.length)), (n) => !taken.has(`path_${n}`))
	return `path_${Option.getOrElse(free, () => Num.increment(paths.length))}`
}
const nonEmpty = <A>(xs: ReadonlyArray<A>): Option.Option<Arr.NonEmptyReadonlyArray<A>> =>
	Arr.isReadonlyArrayNonEmpty(xs) ? Option.some(xs) : Option.none()
const setAt = <A>(xs: Arr.NonEmptyReadonlyArray<A>, index: number, value: A): Arr.NonEmptyReadonlyArray<A> =>
	Arr.map(xs, (current, i) => (i === index ? value : current))
const removedAt = <A>(xs: Arr.NonEmptyReadonlyArray<A>, index: number) => nonEmpty(Arr.remove(xs, index))

const edit = (node: AlertFlowNode) => Msg.EditedNode({ node })

const decodeRule = Schema.decodeUnknownOption(AlertRuleId)
const decodeDestination = Schema.decodeUnknownOption(AlertDestinationId)
const decodeChain = Schema.decodeUnknownOption(EscalationChainId)
const decodeStatusPage = Schema.decodeUnknownOption(StatusPageId)
const decodeComponent = Schema.decodeUnknownOption(StatusPageComponentId)
const isLabel = Schema.is(AlertFlowNodeId)

/** A labelled switch whose text sits beside it. */
const SwitchLine = (
	h: H,
	options: Readonly<{ id: string; isChecked: boolean; ariaLabel: string; text: string; onToggle: Msg }>,
) =>
	HStack(h, { gap: "2" }).children(
		...SwitchControl(h, {
			id: options.id,
			inputId: `${options.id}-input`,
			isChecked: options.isChecked,
			ariaLabel: options.ariaLabel,
			onToggle: options.onToggle,
		}),
		Typography(h, { size: "ui" }).children(options.text),
	)

/** A dashed "Add ..." under a list of parts. */
const AddButton = (h: H, text: string, message: Msg, variant: "dashed" | "ghost-muted" = "dashed") =>
	Button(h, { variant, size: "xs" }, [Icon(h, "PlusIcon"), text]).on("click", message)

const SeverityPicker = (h: H, node: AlertFlowNodeOf<"notify"> | AlertFlowNodeOf<"page">) =>
	Captioned(
		h,
		{ text: "Severity" },
		SegmentedSelect(h, {
			ariaLabel: "Severity",
			size: "sm",
			value: node.severity,
			options: [
				{ value: "warning", label: "Warning" },
				{ value: "critical", label: "Critical" },
			],
			onChange: (severity) => edit({ ...node, severity }),
		}),
	)

/** Synced rows have no second read to ask for, so the way out keeps the draft. */
const SyncGaveUp = (h: H) =>
	Typography(h, { size: "xs", tone: "muted", as: "p" }).children("Save first, then reload the page.")

const signalFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"signal">): Fields => {
	const refs = ruleRefs(v)
	const picked = Arr.findFirst(refs, (rule) => rule.id === node.rule_id)
	return [
		Labelled(
			h,
			{ id: fieldId(node.id, "rule"), isSelect: true, text: "Rule" },
			SelectInput(
				h,
				{
					id: fieldId(node.id, "rule"),
					value: isUnset(node.rule_id) ? "" : node.rule_id,
					placeholder: v.isRulesUnavailable
						? "Couldn't load rules"
						: v.rules === null
							? "Loading…"
							: "Pick a rule…",
					onChange: (raw) =>
						Option.match(decodeRule(raw), {
							onNone: () => edit(node),
							onSome: (rule_id) => edit({ ...node, rule_id }),
						}),
				},
				Arr.filter(
					[
						selectGroup(
							"Rules",
							Arr.map(
								Arr.filter(refs, (rule) => !rule.isManaged),
								(rule) => ({ value: rule.id, label: rule.name }),
							),
						),
						selectGroup(
							"Managed, read-only",
							Arr.map(
								Arr.filter(refs, (rule) => rule.isManaged),
								(rule) => ({ value: rule.id, label: rule.name }),
							),
						),
					],
					(entry) => entry._tag !== "Group" || entry.items.length > 0,
				),
			),
		),
		v.isRulesUnavailable && SyncGaveUp(h),
		Option.exists(picked, (rule) => rule.isManaged) &&
			Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
				"Managed by its SLO, uptime monitor, budget or detection. The flow reads its breaches; edit the rule where it is owned.",
			),
	]
}

const correlateFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"correlate">): Fields => [
	Captioned(
		h,
		{ text: "Signals" },
		SegmentedSelect(h, {
			ariaLabel: "Signals",
			size: "sm",
			value: node.mode,
			options: [
				{ value: "all", label: "All" },
				{ value: "any", label: "Any" },
				{ value: "sequence", label: "In order" },
			],
			onChange: (mode) => edit({ ...node, mode }),
		}),
	),
	WholeInput(h, v.model, {
		nodeId: node.id,
		field: "within",
		text: "Within minutes",
		value: node.within_minutes,
		min: 1,
		max: 1440,
		apply: (within_minutes) => ({ ...node, within_minutes }),
	}),
	Labelled(
		h,
		{
			id: fieldId(node.id, "groups"),
			text: "Match groups on",
			error: v.model.fieldErrors[`${node.id}.groups`],
		},
		TextInput(h, v.model, {
			id: fieldId(node.id, "groups"),
			value: Arr.join(node.match_groups_on, ", "),
			placeholder: "http.route",
			onInput: (raw) => {
				const keys = Arr.filter(Arr.map(Str.split(raw, ","), Str.trim), Str.isNonEmpty)
				return keys.length > 5
					? Msg.EnteredInvalidField({ key: `${node.id}.groups`, message: "Up to 5 attributes" })
					: edit({ ...node, match_groups_on: keys })
			},
		}),
	),
]

const GATE_TYPES = [
	["deploy", "A deploy started"],
	["maintenance", "Maintenance is on"],
	["silence", "It is silenced"],
	["schedule", "Time of day"],
	["condition", "A value"],
] as const

const defaultGate = (type: AlertFlowGateCondition["type"]): AlertFlowGateCondition => {
	switch (type) {
		case "deploy":
			return { type, service_name: null, within_minutes: 15 }
		case "maintenance":
			return { type }
		case "silence":
			return { type }
		case "schedule":
			return {
				type,
				time_zone: "UTC",
				days: [1, 2, 3, 4, 5],
				start_hour: 9,
				end_hour: 18,
				suppress_inside: false,
			}
		case "condition":
			return { type, condition: { field: "trigger.severity", op: "eq", value: "warning" } }
	}
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const

const gateConditionFields = (
	h: H,
	v: FieldsView,
	node: AlertFlowNodeOf<"gate">,
	condition: AlertFlowGateCondition,
	index: number,
): Fields => {
	const set = (next: AlertFlowGateCondition): AlertFlowNode => ({
		...node,
		conditions: setAt(node.conditions, index, next),
	})
	switch (condition.type) {
		case "deploy":
			return [
				Labelled(
					h,
					{ id: fieldId(node.id, `c${index}-service`), text: "Service" },
					TextInput(h, v.model, {
						id: fieldId(node.id, `c${index}-service`),
						value: condition.service_name ?? "",
						placeholder: "Any service",
						onInput: (raw) =>
							edit(
								set({
									...condition,
									service_name: Str.trim(raw) === "" ? null : Str.trim(raw),
								}),
							),
					}),
				),
				WholeInput(h, v.model, {
					nodeId: node.id,
					field: `c${index}-within`,
					text: "In the last minutes",
					value: condition.within_minutes,
					min: 1,
					max: 1440,
					apply: (within_minutes) => set({ ...condition, within_minutes }),
				}),
			]
		case "maintenance":
		case "silence":
			return []
		case "schedule":
			return [
				MultiSegmentedSelect(h, {
					ariaLabel: "Days",
					size: "sm",
					value: Arr.map(condition.days, (day) => DAYS[day] ?? "Sun"),
					options: Arr.map(DAYS, (day) => ({ value: day, label: day, ariaLabel: day })),
					onToggle: (day) => {
						const n = Option.getOrElse(
							Arr.findFirstIndex(DAYS, (d) => d === day),
							() => 0,
						)
						const days = Arr.contains(condition.days, n)
							? Arr.filter(condition.days, (d) => d !== n)
							: Arr.sort(Arr.append(condition.days, n), (a: number, b: number) =>
									a < b ? -1 : a > b ? 1 : 0,
								)
						return days.length === 0 ? edit(node) : edit(set({ ...condition, days }))
					},
				}),
				HStack(h, { gap: "2", align: "start" }).children(
					WholeInput(h, v.model, {
						nodeId: node.id,
						field: `c${index}-start`,
						text: "From hour",
						value: condition.start_hour,
						min: 0,
						max: 23,
						apply: (start_hour) => set({ ...condition, start_hour }),
					}),
					WholeInput(h, v.model, {
						nodeId: node.id,
						field: `c${index}-end`,
						text: "To hour",
						value: condition.end_hour,
						min: 1,
						max: 24,
						apply: (end_hour) => set({ ...condition, end_hour }),
					}),
				),
				Labelled(
					h,
					{
						id: fieldId(node.id, `c${index}-tz`),
						text: "Time zone",
						error: v.model.fieldErrors[`${node.id}.c${index}-tz`],
					},
					TextInput(h, v.model, {
						id: fieldId(node.id, `c${index}-tz`),
						value: condition.time_zone,
						onInput: (raw) =>
							Str.trim(raw) === ""
								? Msg.EnteredInvalidField({
										key: `${node.id}.c${index}-tz`,
										message: "Enter a time zone",
									})
								: edit(set({ ...condition, time_zone: Str.trim(raw) })),
					}),
				),
				SegmentedSelect(h, {
					ariaLabel: "Suppress",
					size: "sm",
					value: condition.suppress_inside ? "inside" : "outside",
					options: [
						{ value: "outside", label: "Outside these hours" },
						{ value: "inside", label: "Inside these hours" },
					],
					onChange: (value) => edit(set({ ...condition, suppress_inside: value === "inside" })),
				}),
			]
		case "condition":
			return [
				ConditionRow(h, v.model, {
					nodeId: node.id,
					key: `c${index}`,
					condition: condition.condition,
					onChange: (next) => set({ ...condition, condition: next }),
				}),
			]
	}
}

const gateFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"gate">): Fields => [
	...Arr.map(node.conditions, (condition, index) =>
		VStack(h, { gap: "2", className: "rounded-md border border-border-subtle p-2.5" }).children(
			HStack(h, { gap: "1.5" }).children(
				h.div.class("min-w-0 grow").children(
					SelectInput(
						h,
						{
							id: fieldId(node.id, `c${index}-type`),
							value: condition.type,
							ariaLabel: "Condition type",
							onChange: (raw) =>
								Option.match(
									Arr.findFirst(GATE_TYPES, ([type]) => type === raw),
									{
										onNone: () => edit(node),
										onSome: ([type]) =>
											edit({
												...node,
												conditions: setAt(node.conditions, index, defaultGate(type)),
											}),
									},
								),
						},
						Arr.map(GATE_TYPES, ([value, text]) => selectOption(value, text)),
					),
				),
				node.conditions.length > 1 &&
					RemoveButton(
						h,
						"Remove condition",
						Option.match(removedAt(node.conditions, index), {
							onNone: () => edit(node),
							onSome: (conditions) => edit({ ...node, conditions }),
						}),
					),
			),
			...gateConditionFields(h, v, node, condition, index),
		),
	),
	node.conditions.length < 8 &&
		AddButton(
			h,
			"Add condition",
			edit({ ...node, conditions: Arr.append(node.conditions, defaultGate("maintenance")) }),
		),
]

const waitFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"wait">): Fields => [
	WholeInput(h, v.model, {
		nodeId: node.id,
		field: "minutes",
		text: "Wait minutes",
		value: node.minutes,
		min: 1,
		max: 1440,
		apply: (minutes) => ({ ...node, minutes }),
	}),
	SwitchLine(h, {
		id: fieldId(node.id, "recheck"),
		isChecked: node.recheck,
		ariaLabel: "Recheck the trigger after waiting",
		text: "Then recheck the trigger still holds",
		onToggle: edit({ ...node, recheck: !node.recheck }),
	}),
]

const GATHER_TYPES = [
	["top_failing_routes", "Top failing routes"],
	["recent_deploys", "Recent deploys"],
	["error_traces", "Error traces"],
	["recent_logs", "Recent logs"],
] as const

const defaultGather = (type: AlertFlowGatherItem["type"]): AlertFlowGatherItem =>
	type === "recent_logs" ? { type, limit: 20, min_severity: "error" } : { type, limit: 5 }

const gatherFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"gather">): Fields => {
	const set = (index: number, item: AlertFlowGatherItem): AlertFlowNode => ({
		...node,
		items: setAt(node.items, index, item),
	})
	return [
		...Arr.map(node.items, (item, index) =>
			HStack(h, { gap: "1.5", align: "end" }).children(
				h.div.class("min-w-0 grow").children(
					Labelled(
						h,
						{ id: fieldId(node.id, `g${index}-type`), isSelect: true, text: "Gather" },
						SelectInput(
							h,
							{
								id: fieldId(node.id, `g${index}-type`),
								value: item.type,
								onChange: (raw) =>
									Option.match(
										Arr.findFirst(GATHER_TYPES, ([type]) => type === raw),
										{
											onNone: () => edit(node),
											onSome: ([type]) => edit(set(index, defaultGather(type))),
										},
									),
							},
							Arr.map(GATHER_TYPES, ([value, text]) => selectOption(value, text)),
						),
					),
				),
				h.div.class("w-20 shrink-0").children(
					WholeInput(h, v.model, {
						nodeId: node.id,
						field: `g${index}-limit`,
						text: "Up to",
						value: item.limit,
						min: 1,
						max: item.type === "recent_logs" ? 50 : item.type === "recent_deploys" ? 10 : 20,
						apply: (limit) => set(index, { ...item, limit }),
					}),
				),
				node.items.length > 1 &&
					RemoveButton(
						h,
						"Remove",
						Option.match(removedAt(node.items, index), {
							onNone: () => edit(node),
							onSome: (items) => edit({ ...node, items }),
						}),
					),
			),
		),
		node.items.length < 6 &&
			AddButton(
				h,
				"Add query",
				edit({ ...node, items: Arr.append(node.items, defaultGather("recent_deploys")) }),
			),
	]
}

const choicesOf = (raw: string) => Arr.filter(Arr.map(Str.split(raw, ","), Str.trim), Str.isNonEmpty)

const withoutInstructions = (node: AlertFlowNodeOf<"investigate">): AlertFlowNodeOf<"investigate"> => {
	const { instructions: _dropped, ...rest } = node
	return rest
}

const withoutClassify = (node: AlertFlowNodeOf<"investigate">): AlertFlowNodeOf<"investigate"> => {
	const { classify: _dropped, ...rest } = node
	return rest
}

const investigateFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"investigate">): Fields => {
	const choicesKey = `${node.id}.choices`
	const instructionsId = fieldId(node.id, "instructions")
	return [
		WholeInput(h, v.model, {
			nodeId: node.id,
			field: "timeout",
			text: "Wait up to minutes",
			value: node.timeout_minutes,
			min: 1,
			max: 30,
			apply: (timeout_minutes) => ({ ...node, timeout_minutes }),
		}),
		Labelled(
			h,
			{ id: instructionsId, text: "Instructions" },
			Textarea(h, { id: instructionsId, size: "sm" })
				.attrs({ placeholder: "What to look at first, what matters for this service…" })
				.value(v.model.fieldText[instructionsId] ?? node.instructions ?? "")
				.on("input", ({ value }) =>
					typed(
						instructionsId,
						value,
						edit(
							Str.trim(value) === ""
								? withoutInstructions(node)
								: { ...node, instructions: value },
						),
					),
				),
		),
		SwitchLine(h, {
			id: fieldId(node.id, "classify"),
			isChecked: node.classify !== undefined,
			ariaLabel: "Ask a question the diagnosis answers",
			text: "Ask a question, read as diagnosis.classification",
			onToggle:
				node.classify === undefined
					? edit({
							...node,
							classify: {
								question: "Is the cause an upstream provider?",
								choices: ["upstream", "ours"],
							},
						})
					: edit(withoutClassify(node)),
		}),
		...(node.classify === undefined
			? []
			: [
					Labelled(
						h,
						{
							id: fieldId(node.id, "question"),
							text: "Question",
							error: v.model.fieldErrors[`${node.id}.question`],
						},
						TextInput(h, v.model, {
							id: fieldId(node.id, "question"),
							value: node.classify.question,
							onInput: (raw) =>
								node.classify === undefined || Str.trim(raw) === ""
									? Msg.EnteredInvalidField({
											key: `${node.id}.question`,
											message: "Enter a question",
										})
									: edit({ ...node, classify: { ...node.classify, question: raw } }),
						}),
					),
					Labelled(
						h,
						{
							id: fieldId(node.id, "choices"),
							text: "Choices",
							error: v.model.fieldErrors[choicesKey],
						},
						TextInput(h, v.model, {
							id: fieldId(node.id, "choices"),
							value: Arr.join(node.classify.choices, ", "),
							placeholder: "upstream, ours",
							onInput: (raw) => {
								const choices = choicesOf(raw)
								return node.classify !== undefined &&
									Arr.isReadonlyArrayNonEmpty(choices) &&
									choices.length <= 8 &&
									Arr.every(choices, isLabel)
									? edit({ ...node, classify: { ...node.classify, choices } })
									: Msg.EnteredInvalidField({
											key: choicesKey,
											message:
												"1 to 8 choices: lowercase letters, digits and underscores, separated by commas",
										})
							},
						}),
					),
				]),
	]
}

const NEW_CONDITION: AlertFlowCondition = { field: "diagnosis.confidence", op: "eq", value: "high" }

const branchFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"branch">): Fields => {
	const setPath = (
		index: number,
		path: AlertFlowNodeOf<"branch">["paths"][number],
	): AlertFlowNodeOf<"branch"> => ({ ...node, paths: setAt(node.paths, index, path) })
	return [
		...Arr.map(node.paths, (path, index) => {
			const idKey = `${node.id}.p${index}-id`
			return VStack(h, {
				gap: "2",
				className: "rounded-md border border-border-subtle p-2.5",
			}).children(
				HStack(h, { gap: "1.5", align: "end" }).children(
					h.div.class("min-w-0 grow").children(
						Labelled(
							h,
							{
								id: fieldId(node.id, `p${index}-id`),
								text: `Path ${Num.increment(index)}`,
								error: v.model.fieldErrors[idKey],
							},
							TextInput(h, v.model, {
								id: fieldId(node.id, `p${index}-id`),
								value: path.id,
								onInput: (raw) => {
									const id = Str.trim(raw)
									const isTaken =
										id === "otherwise" ||
										Arr.some(node.paths, (other, i) => i !== index && other.id === id)
									return isLabel(id) && !isTaken
										? Msg.RenamedBranchPath({
												from: path.id,
												to: id,
												node: setPath(index, { ...path, id }),
											})
										: Msg.EnteredInvalidField({
												key: idKey,
												message: isTaken
													? "Each path needs its own name"
													: "Lowercase letters, digits and underscores, starting with a letter",
											})
								},
							}),
						),
					),
					node.paths.length > 1 &&
						RemoveButton(
							h,
							"Remove path",
							Option.match(removedAt(node.paths, index), {
								onNone: () => edit(node),
								onSome: (paths) => edit({ ...node, paths }),
							}),
						),
				),
				Eyebrow(h, {}, [path.when.length === 0 ? "Always matches" : "When all hold"]),
				...Arr.map(path.when, (condition, ci) =>
					ConditionRow(h, v.model, {
						nodeId: node.id,
						key: `p${index}-c${ci}`,
						condition,
						onChange: (next) =>
							setPath(index, {
								...path,
								when: Arr.map(path.when, (current, i) => (i === ci ? next : current)),
							}),
						onRemove: edit(setPath(index, { ...path, when: Arr.remove(path.when, ci) })),
					}),
				),
				path.when.length < 8 &&
					AddButton(
						h,
						"Add condition",
						edit(setPath(index, { ...path, when: Arr.append(path.when, NEW_CONDITION) })),
						"ghost-muted",
					),
			)
		}),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
			"Anything no path matches takes otherwise.",
		),
		node.paths.length < 6 &&
			AddButton(
				h,
				"Add path",
				edit({
					...node,
					paths: Arr.append(node.paths, { id: nextPathId(node.paths), when: [NEW_CONDITION] }),
				}),
			),
	]
}

/** A destination's brand mark, at the size of the select's text. */
const DestinationLogo = (h: H, v: FieldsView, id: string, size = 30) =>
	Option.match(
		Option.flatMap(
			Arr.findFirst(v.destinations ?? [], (row) => row.id === id),
			rowToAlertDestinationDocument,
		),
		{
			onNone: () => undefined,
			onSome: (destination) =>
				ProviderLogo(h, {
					type: destination.type,
					chatConnector: destination.chatConnector ?? undefined,
					size,
					isBare: true,
					className: "inline-flex shrink-0",
					isLogoBroken: Arr.contains(v.model.brokenLogos, destination.type),
					onLogoError: Msg.FailedLoadProviderLogo({ type: destination.type }),
				}),
		},
	)

const notifyFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"notify">): Fields => {
	const refs = destinationRefs(v)
	const picked = Arr.filter(node.destination_ids, (id) => !isUnset(id))
	const nameOf = (id: string) =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(refs, (ref) => ref.id === id),
				(ref) => ref.name,
			),
			() =>
				v.isDestinationsUnavailable
					? "Unknown destination"
					: v.destinations === null
						? "Loading…"
						: "A deleted destination",
		)
	return [
		Labelled(
			h,
			{ id: fieldId(node.id, "destinations"), isSelect: true, text: "Destinations" },
			VStack(h, { gap: "2" }).children(
				picked.length > 0 &&
					HStack(h, { gap: "1", wrap: true }).children(
						...Arr.map(picked, (id) =>
							RemovableChip(h, {
								label: nameOf(id),
								leading: DestinationLogo(h, v, id, 26),
								onRemove: edit({
									...node,
									destination_ids: Option.getOrElse(
										nonEmpty(Arr.filter(picked, (other) => other !== id)),
										(): Arr.NonEmptyReadonlyArray<AlertDestinationId> => [
											UNSET_DESTINATION,
										],
									),
								}),
							}),
						),
					),
				SelectInput(
					h,
					{
						id: fieldId(node.id, "destinations"),
						value: "",
						placeholder: v.isDestinationsUnavailable
							? "Couldn't load destinations"
							: v.destinations === null
								? "Loading…"
								: "Add a destination…",
						optionIcon: (id) => DestinationLogo(h, v, id),
						onChange: (raw) =>
							Option.match(decodeDestination(raw), {
								onNone: () => edit(node),
								onSome: (id) => edit({ ...node, destination_ids: Arr.append(picked, id) }),
							}),
					},
					Arr.map(
						Arr.filter(refs, (ref) => !Arr.some(picked, (id) => id === ref.id)),
						(ref) => selectOption(ref.id, ref.name),
					),
				),
			),
		),
		v.isDestinationsUnavailable && SyncGaveUp(h),
		SeverityPicker(h, node),
	]
}

/** A list the picker could not load: offer to read it again. */
const RetryList = (h: H, v: FieldsView, list: FailedList) =>
	Arr.contains(v.failedLists, list) &&
	Button(h, { size: "sm", variant: "outline" }, ["Try again"]).on("click", Msg.ClickedRetryList({ list }))

const pageFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"page">): Fields => [
	Labelled(
		h,
		{ id: fieldId(node.id, "chain"), isSelect: true, text: "Escalation chain" },
		SelectInput(
			h,
			{
				id: fieldId(node.id, "chain"),
				value: isUnset(node.escalation_chain_id) ? "" : node.escalation_chain_id,
				placeholder: Arr.contains(v.failedLists, "chains")
					? "Couldn't load escalation chains"
					: v.chains === null
						? "Loading…"
						: "Pick a chain…",
				onChange: (raw) =>
					Option.match(decodeChain(raw), {
						onNone: () => edit(node),
						onSome: (escalation_chain_id) => edit({ ...node, escalation_chain_id }),
					}),
			},
			Arr.map(chainRefs(v), (chain) => selectOption(chain.id, chain.name)),
		),
	),
	RetryList(h, v, "chains"),
	SeverityPicker(h, node),
]

const statusPageFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"status_page">): Fields => {
	const pages = v.statusPages ?? []
	const components = Option.match(
		Arr.findFirst(pages, (page) => page.id === node.status_page_id),
		{ onNone: () => [], onSome: (page) => page.components },
	)
	return [
		Labelled(
			h,
			{ id: fieldId(node.id, "page"), isSelect: true, text: "Status page" },
			SelectInput(
				h,
				{
					id: fieldId(node.id, "page"),
					value: isUnset(node.status_page_id) ? "" : node.status_page_id,
					placeholder: Arr.contains(v.failedLists, "statusPages")
						? "Couldn't load status pages"
						: v.statusPages === null
							? "Loading…"
							: "Pick a status page…",
					onChange: (raw) =>
						Option.match(decodeStatusPage(raw), {
							onNone: () => edit(node),
							onSome: (status_page_id) =>
								edit({ ...node, status_page_id, component_id: UNSET_COMPONENT }),
						}),
				},
				Arr.map(pages, (page) => selectOption(page.id, page.name)),
			),
		),
		Labelled(
			h,
			{ id: fieldId(node.id, "component"), isSelect: true, text: "Component" },
			SelectInput(
				h,
				{
					id: fieldId(node.id, "component"),
					value: isUnset(node.component_id) ? "" : node.component_id,
					placeholder: "Pick a component…",
					isDisabled: isUnset(node.status_page_id),
					onChange: (raw) =>
						Option.match(decodeComponent(raw), {
							onNone: () => edit(node),
							onSome: (component_id) => edit({ ...node, component_id }),
						}),
				},
				Arr.map(components, (c) => selectOption(c.id, c.name)),
			),
		),
		Captioned(
			h,
			{ text: "Set it to" },
			SegmentedSelect(h, {
				ariaLabel: "Component status",
				size: "sm",
				value: node.status,
				options: [
					{ value: "degraded", label: "Degraded" },
					{ value: "down", label: "Down" },
				],
				onChange: (status) => edit({ ...node, status }),
			}),
		),
		RetryList(h, v, "statusPages"),
	]
}

const EVENT_TYPES = [
	["unacknowledged", "Unacknowledged for a while"],
	["resolved", "Resolved"],
	["repeated", "Repeats"],
] as const

const incidentEventFields = (h: H, v: FieldsView, node: AlertFlowNodeOf<"incident_event">): Fields => {
	const { event } = node
	return [
		Labelled(
			h,
			{ id: fieldId(node.id, "event"), isSelect: true, text: "When the incident" },
			SelectInput(
				h,
				{
					id: fieldId(node.id, "event"),
					value: event.type,
					onChange: (raw) =>
						raw === "resolved"
							? edit({ ...node, event: { type: "resolved" } })
							: raw === "repeated"
								? edit({
										...node,
										event: { type: "repeated", count: 3, within_minutes: 1440 },
									})
								: edit({ ...node, event: { type: "unacknowledged", after_minutes: 15 } }),
				},
				Arr.map(EVENT_TYPES, ([value, text]) => selectOption(value, text)),
			),
		),
		...(event.type === "unacknowledged"
			? [
					WholeInput(h, v.model, {
						nodeId: node.id,
						field: "after",
						text: "After minutes",
						value: event.after_minutes,
						min: 1,
						max: 1440,
						apply: (after_minutes) => ({ ...node, event: { ...event, after_minutes } }),
					}),
				]
			: event.type === "repeated"
				? [
						WholeInput(h, v.model, {
							nodeId: node.id,
							field: "count",
							text: "Incidents",
							value: event.count,
							min: 2,
							max: 50,
							apply: (count) => ({ ...node, event: { ...event, count } }),
						}),
						WholeInput(h, v.model, {
							nodeId: node.id,
							field: "within",
							text: "Within minutes",
							value: event.within_minutes,
							min: 1,
							max: 1440,
							apply: (within_minutes) => ({ ...node, event: { ...event, within_minutes } }),
						}),
					]
				: []),
	]
}

const endFields = (h: H, node: AlertFlowNodeOf<"end">): Fields => [
	Captioned(
		h,
		{ text: "Record the run as" },
		SegmentedSelect(h, {
			ariaLabel: "Outcome",
			size: "sm",
			value: node.outcome,
			options: [
				{ value: "done", label: "Done" },
				{ value: "suppressed", label: "Suppressed" },
				{ value: "recovered", label: "Recovered" },
			],
			onChange: (outcome) => edit({ ...node, outcome }),
		}),
	),
]

/** The selected node's form. */
export const nodeFields = (h: H, v: FieldsView, node: AlertFlowNode): Fields => {
	switch (node.kind) {
		case "signal":
			return signalFields(h, v, node)
		case "correlate":
			return correlateFields(h, v, node)
		case "gate":
			return gateFields(h, v, node)
		case "wait":
			return waitFields(h, v, node)
		case "gather":
			return gatherFields(h, v, node)
		case "investigate":
			return investigateFields(h, v, node)
		case "branch":
			return branchFields(h, v, node)
		case "notify":
			return notifyFields(h, v, node)
		case "page":
			return pageFields(h, v, node)
		case "status_page":
			return statusPageFields(h, v, node)
		case "incident_event":
			return incidentEventFields(h, v, node)
		case "end":
			return endFields(h, node)
	}
}
