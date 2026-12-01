import {
	type AlertFlowCondition,
	type AlertFlowGatherItem,
	type AlertFlowGateCondition,
	AlertFlowLabel,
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
import { Array as Arr, Option, Schema, String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { button } from "@maple/views/ui/button"
import { icon } from "@maple/views/ui/icon"
import { nativeOptGroup, nativeOption } from "@maple/views/ui/native-select"
import { removableChip } from "@maple/views/ui/removable-chip"
import { multiSegmentedSelect, segmentedSelect } from "@maple/views/ui/segmented-select"
import { hstack, vstack } from "@maple/views/ui/stack"
import { switchControl } from "@maple/views/ui/switch"
import { textarea } from "@maple/views/ui/textarea"
import { typography } from "@maple/views/ui/typography"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { isUnset, UNSET_COMPONENT, UNSET_DESTINATION } from "../shared/graph"
import { chainRefs, destinationRefs, ruleRefs } from "./derive"
import { Message, type Model } from "./model"
import {
	conditionRow,
	fieldId,
	captioned,
	labelled,
	removeButton,
	selectInput,
	textInput,
	wholeInput,
} from "./view-fields"

// The inspector's form for each node kind. Every control edits the node in place.

type H = HtmlBuilder<Message>

/** The first `path_N` no path uses: a removed path's id is never handed out twice. */
const nextPathId = (paths: ReadonlyArray<{ readonly id: string }>): string => {
	const taken = new Set(Arr.map(paths, (path) => path.id))
	const free = Arr.findFirst(Arr.range(1, paths.length + 1), (n) => !taken.has(`path_${n}`))
	return `path_${Option.getOrElse(free, () => paths.length + 1)}`
}
const nonEmpty = <A>(xs: ReadonlyArray<A>): Option.Option<Arr.NonEmptyReadonlyArray<A>> =>
	Arr.isReadonlyArrayNonEmpty(xs) ? Option.some(xs) : Option.none()
const setAt = <A>(xs: Arr.NonEmptyReadonlyArray<A>, index: number, value: A): Arr.NonEmptyReadonlyArray<A> =>
	Arr.map(xs, (current, i) => (i === index ? value : current))
const removedAt = <A>(xs: Arr.NonEmptyReadonlyArray<A>, index: number) => nonEmpty(Arr.remove(xs, index))

const edit = (node: AlertFlowNode) => Message.EditedNode({ node })

const decodeRule = Schema.decodeUnknownOption(AlertRuleId)
const decodeDestination = Schema.decodeUnknownOption(AlertDestinationId)
const decodeChain = Schema.decodeUnknownOption(EscalationChainId)
const decodeStatusPage = Schema.decodeUnknownOption(StatusPageId)
const decodeComponent = Schema.decodeUnknownOption(StatusPageComponentId)
const isLabel = Schema.is(AlertFlowLabel)

const severityPicker = (h: H, node: AlertFlowNodeOf<"notify"> | AlertFlowNodeOf<"page">): Html =>
	captioned(
		h,
		{ text: "Severity" },
		segmentedSelect(h, {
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

const signalFields = (h: H, model: Model, node: AlertFlowNodeOf<"signal">): ReadonlyArray<Html> => {
	const refs = ruleRefs(model)
	const picked = Arr.findFirst(refs, (rule) => rule.id === node.rule_id)
	return [
		labelled(
			h,
			{ id: fieldId(node.id, "rule"), text: "Rule" },
			selectInput(
				h,
				{
					id: fieldId(node.id, "rule"),
					value: isUnset(node.rule_id) ? "" : node.rule_id,
					onChange: (raw) =>
						Option.match(decodeRule(raw), {
							onNone: () => edit(node),
							onSome: (rule_id) => edit({ ...node, rule_id }),
						}),
				},
				[
					nativeOption("", model.rules === null ? "Loading…" : "Pick a rule…"),
					nativeOptGroup(
						"Rules",
						Arr.map(
							Arr.filter(refs, (rule) => !rule.isManaged),
							(rule) => ({ value: rule.id, label: rule.name }),
						),
					),
					nativeOptGroup(
						"Managed, read-only",
						Arr.map(
							Arr.filter(refs, (rule) => rule.isManaged),
							(rule) => ({ value: rule.id, label: rule.name }),
						),
					),
				],
			),
		),
		...(Option.exists(picked, (rule) => rule.isManaged)
			? [
					typography(h, { size: "xs", tone: "muted", as: "p" }, [
						"Managed by its SLO, uptime check, budget or detection. The flow reads its breaches; edit the rule where it is owned.",
					]),
				]
			: []),
	]
}

const correlateFields = (h: H, model: Model, node: AlertFlowNodeOf<"correlate">): ReadonlyArray<Html> => [
	captioned(
		h,
		{ text: "Signals" },
		segmentedSelect(h, {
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
	wholeInput(h, model, {
		nodeId: node.id,
		field: "within",
		text: "Within minutes",
		value: node.within_minutes,
		min: 1,
		max: 1440,
		apply: (within_minutes) => ({ ...node, within_minutes }),
	}),
	labelled(
		h,
		{ id: fieldId(node.id, "groups"), text: "Match groups on" },
		textInput(h, model, {
			id: fieldId(node.id, "groups"),
			value: Arr.join(node.match_groups_on, ", "),
			placeholder: "http.route",
			onInput: (raw) =>
				edit({
					...node,
					match_groups_on: Arr.take(
						Arr.filter(Arr.map(Str.split(raw, ","), Str.trim), Str.isNonEmpty),
						5,
					),
				}),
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
	model: Model,
	node: AlertFlowNodeOf<"gate">,
	condition: AlertFlowGateCondition,
	index: number,
): ReadonlyArray<Html> => {
	const set = (next: AlertFlowGateCondition): AlertFlowNode => ({
		...node,
		conditions: setAt(node.conditions, index, next),
	})
	switch (condition.type) {
		case "deploy":
			return [
				labelled(
					h,
					{ id: fieldId(node.id, `c${index}-service`), text: "Service" },
					textInput(h, model, {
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
				wholeInput(h, model, {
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
				multiSegmentedSelect(h, {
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
				hstack(h, { gap: "2", align: "start" }, [
					wholeInput(h, model, {
						nodeId: node.id,
						field: `c${index}-start`,
						text: "From hour",
						value: condition.start_hour,
						min: 0,
						max: 23,
						apply: (start_hour) => set({ ...condition, start_hour }),
					}),
					wholeInput(h, model, {
						nodeId: node.id,
						field: `c${index}-end`,
						text: "To hour",
						value: condition.end_hour,
						min: 1,
						max: 24,
						apply: (end_hour) => set({ ...condition, end_hour }),
					}),
				]),
				labelled(
					h,
					{ id: fieldId(node.id, `c${index}-tz`), text: "Time zone" },
					textInput(h, model, {
						id: fieldId(node.id, `c${index}-tz`),
						value: condition.time_zone,
						onInput: (raw) =>
							Str.trim(raw) === ""
								? edit(node)
								: edit(set({ ...condition, time_zone: Str.trim(raw) })),
					}),
				),
				segmentedSelect(h, {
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
				conditionRow(h, model, {
					nodeId: node.id,
					key: `c${index}`,
					condition: condition.condition,
					onChange: (next) => set({ ...condition, condition: next }),
				}),
			]
	}
}

const gateFields = (h: H, model: Model, node: AlertFlowNodeOf<"gate">): ReadonlyArray<Html> => [
	...Arr.map(node.conditions, (condition, index) =>
		vstack(h, { gap: "2", className: "rounded-md border border-border-subtle p-2.5" }, [
			hstack(h, { gap: "1.5" }, [
				h.div(
					[h.Class("min-w-0 grow")],
					[
						selectInput(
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
													conditions: setAt(
														node.conditions,
														index,
														defaultGate(type),
													),
												}),
										},
									),
							},
							Arr.map(GATE_TYPES, ([value, text]) => nativeOption(value, text)),
						),
					],
				),
				...(node.conditions.length > 1
					? [
							removeButton(
								h,
								"Remove condition",
								Option.match(removedAt(node.conditions, index), {
									onNone: () => edit(node),
									onSome: (conditions) => edit({ ...node, conditions }),
								}),
							),
						]
					: []),
			]),
			...gateConditionFields(h, model, node, condition, index),
		]),
	),
	...(node.conditions.length < 8
		? [
				button(
					h,
					{
						variant: "dashed",
						size: "xs",
						attributes: [
							h.OnClick(
								edit({
									...node,
									conditions: Arr.append(node.conditions, defaultGate("maintenance")),
								}),
							),
						],
					},
					[icon(h, "PlusIcon"), "Add condition"],
				),
			]
		: []),
]

const waitFields = (h: H, model: Model, node: AlertFlowNodeOf<"wait">): ReadonlyArray<Html> => [
	wholeInput(h, model, {
		nodeId: node.id,
		field: "minutes",
		text: "Wait minutes",
		value: node.minutes,
		min: 1,
		max: 1440,
		apply: (minutes) => ({ ...node, minutes }),
	}),
	hstack(h, { gap: "2" }, [
		...switchControl(h, {
			id: fieldId(node.id, "recheck"),
			inputId: fieldId(node.id, "recheck-input"),
			isChecked: node.recheck,
			ariaLabel: "Recheck the trigger after waiting",
			onToggle: edit({ ...node, recheck: !node.recheck }),
		}),
		typography(h, { size: "ui" }, ["Then recheck the trigger still holds"]),
	]),
]

const GATHER_TYPES = [
	["top_failing_routes", "Top failing routes"],
	["recent_deploys", "Recent deploys"],
	["error_traces", "Error traces"],
	["recent_logs", "Recent logs"],
] as const

const defaultGather = (type: AlertFlowGatherItem["type"]): AlertFlowGatherItem =>
	type === "recent_logs" ? { type, limit: 20, min_severity: "error" } : { type, limit: 5 }

const gatherFields = (h: H, model: Model, node: AlertFlowNodeOf<"gather">): ReadonlyArray<Html> => {
	const set = (index: number, item: AlertFlowGatherItem): AlertFlowNode => ({
		...node,
		items: setAt(node.items, index, item),
	})
	return [
		...Arr.map(node.items, (item, index) =>
			hstack(h, { gap: "1.5", align: "end" }, [
				h.div(
					[h.Class("min-w-0 grow")],
					[
						labelled(
							h,
							{ id: fieldId(node.id, `g${index}-type`), text: "Gather" },
							selectInput(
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
								Arr.map(GATHER_TYPES, ([value, text]) => nativeOption(value, text)),
							),
						),
					],
				),
				h.div(
					[h.Class("w-20 shrink-0")],
					[
						wholeInput(h, model, {
							nodeId: node.id,
							field: `g${index}-limit`,
							text: "Up to",
							value: item.limit,
							min: 1,
							max: item.type === "recent_logs" ? 50 : item.type === "recent_deploys" ? 10 : 20,
							apply: (limit) => set(index, { ...item, limit }),
						}),
					],
				),
				...(node.items.length > 1
					? [
							removeButton(
								h,
								"Remove",
								Option.match(removedAt(node.items, index), {
									onNone: () => edit(node),
									onSome: (items) => edit({ ...node, items }),
								}),
							),
						]
					: []),
			]),
		),
		...(node.items.length < 6
			? [
					button(
						h,
						{
							variant: "dashed",
							size: "xs",
							attributes: [
								h.OnClick(
									edit({
										...node,
										items: Arr.append(node.items, defaultGather("recent_deploys")),
									}),
								),
							],
						},
						[icon(h, "PlusIcon"), "Add query"],
					),
				]
			: []),
	]
}

const choicesOf = (raw: string) => Arr.filter(Arr.map(Str.split(raw, ","), Str.trim), Str.isNonEmpty)

const investigateFields = (h: H, model: Model, node: AlertFlowNodeOf<"investigate">): ReadonlyArray<Html> => {
	const choicesKey = `${node.id}.choices`
	return [
		wholeInput(h, model, {
			nodeId: node.id,
			field: "timeout",
			text: "Wait up to minutes",
			value: node.timeout_minutes,
			min: 1,
			max: 30,
			apply: (timeout_minutes) => ({ ...node, timeout_minutes }),
		}),
		labelled(
			h,
			{ id: fieldId(node.id, "instructions"), text: "Instructions" },
			textarea(h, {
				id: fieldId(node.id, "instructions"),
				size: "sm",
				defaultValue: node.instructions ?? "",
				attributes: [
					h.Placeholder("What to look at first, what matters for this service…"),
					h.OnInput((raw) => {
						const { instructions: _dropped, ...rest } = node
						return edit(Str.trim(raw) === "" ? rest : { ...rest, instructions: raw })
					}),
				],
			}),
		),
		hstack(h, { gap: "2" }, [
			...switchControl(h, {
				id: fieldId(node.id, "classify"),
				inputId: fieldId(node.id, "classify-input"),
				isChecked: node.classify !== undefined,
				ariaLabel: "Ask a question the diagnosis answers",
				onToggle:
					node.classify === undefined
						? edit({
								...node,
								classify: {
									question: "Is the cause an upstream provider?",
									choices: ["upstream", "ours"],
								},
							})
						: edit(
								(() => {
									const { classify: _dropped, ...rest } = node
									return rest
								})(),
							),
			}),
			typography(h, { size: "ui" }, ["Ask a question, read as diagnosis.classification"]),
		]),
		...(node.classify === undefined
			? []
			: [
					labelled(
						h,
						{ id: fieldId(node.id, "question"), text: "Question" },
						textInput(h, model, {
							id: fieldId(node.id, "question"),
							value: node.classify.question,
							onInput: (raw) =>
								node.classify === undefined || Str.trim(raw) === ""
									? edit(node)
									: edit({ ...node, classify: { ...node.classify, question: raw } }),
						}),
					),
					labelled(
						h,
						{
							id: fieldId(node.id, "choices"),
							text: "Choices",
							error: model.fieldErrors[choicesKey],
						},
						textInput(h, model, {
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
									: Message.EnteredInvalidField({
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

const branchFields = (h: H, model: Model, node: AlertFlowNodeOf<"branch">): ReadonlyArray<Html> => {
	const setPath = (
		index: number,
		path: AlertFlowNodeOf<"branch">["paths"][number],
	): AlertFlowNodeOf<"branch"> => ({
		...node,
		paths: setAt(node.paths, index, path),
	})
	return [
		...Arr.map(node.paths, (path, index) => {
			const idKey = `${node.id}.p${index}-id`
			return vstack(h, { gap: "2", className: "rounded-md border border-border-subtle p-2.5" }, [
				hstack(h, { gap: "1.5", align: "end" }, [
					h.div(
						[h.Class("min-w-0 grow")],
						[
							labelled(
								h,
								{
									id: fieldId(node.id, `p${index}-id`),
									text: `Path ${index + 1}`,
									error: model.fieldErrors[idKey],
								},
								textInput(h, model, {
									id: fieldId(node.id, `p${index}-id`),
									value: path.id,
									onInput: (raw) => {
										const id = Str.trim(raw)
										const isTaken =
											id === "otherwise" ||
											Arr.some(node.paths, (other, i) => i !== index && other.id === id)
										return isLabel(id) && !isTaken
											? Message.RenamedBranchPath({
													from: path.id,
													to: id,
													node: setPath(index, { ...path, id }),
												})
											: Message.EnteredInvalidField({
													key: idKey,
													message: isTaken
														? "Each path needs its own name"
														: "Lowercase letters, digits and underscores, starting with a letter",
												})
									},
								}),
							),
						],
					),
					...(node.paths.length > 1
						? [
								removeButton(
									h,
									"Remove path",
									Option.match(removedAt(node.paths, index), {
										onNone: () => edit(node),
										onSome: (paths) => edit({ ...node, paths }),
									}),
								),
							]
						: []),
				]),
				eyebrow(h, {}, [path.when.length === 0 ? "Always matches" : "When all hold"]),
				...Arr.map(path.when, (condition, ci) =>
					conditionRow(h, model, {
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
				...(path.when.length < 8
					? [
							button(
								h,
								{
									variant: "ghost-muted",
									size: "xs",
									attributes: [
										h.OnClick(
											edit(
												setPath(index, {
													...path,
													when: Arr.append(path.when, NEW_CONDITION),
												}),
											),
										),
									],
								},
								[icon(h, "PlusIcon"), "Add condition"],
							),
						]
					: []),
			])
		}),
		typography(h, { size: "xs", tone: "muted", as: "p" }, ["Anything no path matches takes otherwise."]),
		...(node.paths.length < 6
			? [
					button(
						h,
						{
							variant: "dashed",
							size: "xs",
							attributes: [
								h.OnClick(
									edit({
										...node,
										paths: Arr.append(node.paths, {
											id: nextPathId(node.paths),
											when: [NEW_CONDITION],
										}),
									}),
								),
							],
						},
						[icon(h, "PlusIcon"), "Add path"],
					),
				]
			: []),
	]
}

const notifyFields = (h: H, model: Model, node: AlertFlowNodeOf<"notify">): ReadonlyArray<Html> => {
	const refs = destinationRefs(model)
	const picked = Arr.filter(node.destination_ids, (id) => !isUnset(id))
	const nameOf = (id: string) =>
		Option.getOrElse(
			Option.map(
				Arr.findFirst(refs, (ref) => ref.id === id),
				(ref) => ref.name,
			),
			() => "A deleted destination",
		)
	return [
		labelled(
			h,
			{ id: fieldId(node.id, "destinations"), text: "Destinations" },
			vstack(h, { gap: "2" }, [
				...(picked.length === 0
					? []
					: [
							hstack(
								h,
								{ gap: "1", wrap: true },
								Arr.map(picked, (id) =>
									removableChip(h, {
										label: nameOf(id),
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
						]),
				selectInput(
					h,
					{
						id: fieldId(node.id, "destinations"),
						value: "",
						onChange: (raw) =>
							Option.match(decodeDestination(raw), {
								onNone: () => edit(node),
								onSome: (id) => edit({ ...node, destination_ids: Arr.append(picked, id) }),
							}),
					},
					[
						nativeOption("", model.destinations === null ? "Loading…" : "Add a destination…"),
						...Arr.map(
							Arr.filter(refs, (ref) => !Arr.some(picked, (id) => id === ref.id)),
							(ref) => nativeOption(ref.id, ref.name),
						),
					],
				),
			]),
		),
		severityPicker(h, node),
	]
}

/** A list the picker could not load: say so and offer to read it again. */
const retryList = (h: H, model: Model, list: Model["failedLists"][number]): ReadonlyArray<Html> =>
	Arr.contains(model.failedLists, list)
		? [
				button(
					h,
					{
						size: "sm",
						variant: "outline",
						attributes: [h.OnClick(Message.ClickedRetryList({ list }))],
					},
					["Try again"],
				),
			]
		: []

const pageFields = (h: H, model: Model, node: AlertFlowNodeOf<"page">): ReadonlyArray<Html> => [
	labelled(
		h,
		{ id: fieldId(node.id, "chain"), text: "Escalation chain" },
		selectInput(
			h,
			{
				id: fieldId(node.id, "chain"),
				value: isUnset(node.escalation_chain_id) ? "" : node.escalation_chain_id,
				onChange: (raw) =>
					Option.match(decodeChain(raw), {
						onNone: () => edit(node),
						onSome: (escalation_chain_id) => edit({ ...node, escalation_chain_id }),
					}),
			},
			[
				nativeOption(
					"",
					Arr.contains(model.failedLists, "chains")
						? "Couldn't load escalation chains"
						: model.chains === null
							? "Loading…"
							: "Pick a chain…",
				),
				...Arr.map(chainRefs(model), (chain) => nativeOption(chain.id, chain.name)),
			],
		),
	),
	...retryList(h, model, "chains"),
	severityPicker(h, node),
]

const statusPageFields = (h: H, model: Model, node: AlertFlowNodeOf<"status_page">): ReadonlyArray<Html> => {
	const pages = model.statusPages ?? []
	const components = Option.match(
		Arr.findFirst(pages, (page) => page.id === node.status_page_id),
		{ onNone: () => [], onSome: (page) => page.components },
	)
	const retry = retryList(h, model, "statusPages")
	return [
		labelled(
			h,
			{ id: fieldId(node.id, "page"), text: "Status page" },
			selectInput(
				h,
				{
					id: fieldId(node.id, "page"),
					value: isUnset(node.status_page_id) ? "" : node.status_page_id,
					onChange: (raw) =>
						Option.match(decodeStatusPage(raw), {
							onNone: () => edit(node),
							onSome: (status_page_id) =>
								edit({ ...node, status_page_id, component_id: UNSET_COMPONENT }),
						}),
				},
				[
					nativeOption(
						"",
						Arr.contains(model.failedLists, "statusPages")
							? "Couldn't load status pages"
							: model.statusPages === null
								? "Loading…"
								: "Pick a status page…",
					),
					...Arr.map(pages, (page) => nativeOption(page.id, page.name)),
				],
			),
		),
		labelled(
			h,
			{ id: fieldId(node.id, "component"), text: "Component" },
			selectInput(
				h,
				{
					id: fieldId(node.id, "component"),
					value: isUnset(node.component_id) ? "" : node.component_id,
					isDisabled: isUnset(node.status_page_id),
					onChange: (raw) =>
						Option.match(decodeComponent(raw), {
							onNone: () => edit(node),
							onSome: (component_id) => edit({ ...node, component_id }),
						}),
				},
				[
					nativeOption("", "Pick a component…"),
					...Arr.map(components, (c) => nativeOption(c.id, c.name)),
				],
			),
		),
		captioned(
			h,
			{ text: "Set it to" },
			segmentedSelect(h, {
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
		...retry,
	]
}

const EVENT_TYPES = [
	["unacknowledged", "Unacknowledged for a while"],
	["resolved", "Resolved"],
	["repeated", "Repeats"],
] as const

const incidentEventFields = (
	h: H,
	model: Model,
	node: AlertFlowNodeOf<"incident_event">,
): ReadonlyArray<Html> => {
	const { event } = node
	return [
		labelled(
			h,
			{ id: fieldId(node.id, "event"), text: "When the incident" },
			selectInput(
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
				Arr.map(EVENT_TYPES, ([value, text]) => nativeOption(value, text)),
			),
		),
		...(event.type === "unacknowledged"
			? [
					wholeInput(h, model, {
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
						wholeInput(h, model, {
							nodeId: node.id,
							field: "count",
							text: "Incidents",
							value: event.count,
							min: 2,
							max: 50,
							apply: (count) => ({ ...node, event: { ...event, count } }),
						}),
						wholeInput(h, model, {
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

const endFields = (h: H, node: AlertFlowNodeOf<"end">): ReadonlyArray<Html> => [
	captioned(
		h,
		{ text: "Record the run as" },
		segmentedSelect(h, {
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
export const nodeFields = (h: H, model: Model, node: AlertFlowNode): ReadonlyArray<Html> => {
	switch (node.kind) {
		case "signal":
			return signalFields(h, model, node)
		case "correlate":
			return correlateFields(h, model, node)
		case "gate":
			return gateFields(h, model, node)
		case "wait":
			return waitFields(h, model, node)
		case "gather":
			return gatherFields(h, model, node)
		case "investigate":
			return investigateFields(h, model, node)
		case "branch":
			return branchFields(h, model, node)
		case "notify":
			return notifyFields(h, model, node)
		case "page":
			return pageFields(h, model, node)
		case "status_page":
			return statusPageFields(h, model, node)
		case "incident_event":
			return incidentEventFields(h, model, node)
		case "end":
			return endFields(h, node)
	}
}
