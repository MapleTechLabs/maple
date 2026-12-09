// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The toolbar's variables: a chip per custom or query variable, a box per textbox, and Manage. */
import type { DashboardDocument } from "@maple/domain/http"
import type { VariableValues } from "@maple/query-client"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@maple/views/kit/InputGroup"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr } from "effect"
import { NO_OPTIONS, type OptionsState, optionsSourceOf } from "../model/kit/variables"
import { ViewMessage } from "./messages"
import { VariableChip, VariableChipEvents, variableComboIdOf } from "./VariableChip"

type H = Html.H<ViewMessage>
type Variable = NonNullable<DashboardDocument["variables"]>[number]

export type VariablesOptions = Readonly<{
	orgId: string
	variables: ReadonlyArray<Variable>
	values: VariableValues
	optionsByName: Readonly<Record<string, OptionsState>>
	window: Readonly<{ startTime: string; endTime: string }> | null
	drafts: Readonly<Record<string, string>>
	canManage: boolean
}>

const chipLabel = (variable: Variable): string => variable.label ?? variable.name

/** A textbox variable: typed text, committed on blur or Enter. */
const TextboxControl = (h: H, variable: Variable, current: string, draft: string | undefined) => {
	const label = chipLabel(variable)
	const name = variable.name
	return InputGroup(h, { className: "h-8 w-auto text-xs sm:text-xs" }).children(
		InputGroupAddon(h, {
			className: "border-r border-input pe-2 font-mono text-muted-foreground",
		}).children(label),
		InputGroupInput(h, {
			id: `${variableComboIdOf(name)}-input`,
			size: "sm",
			controlClassName: "w-28 font-mono",
		})
			// Keyed by the committed value, so a URL change resets the input.
			.key(`textbox-${name}-${current}`)
			.attrs({ value: draft ?? current, placeholder: "any", "aria-label": `${label} variable` })
			.on("input", ({ value }) => ViewMessage.ChangedVariableDraft({ name, value }))
			.on("blur", ViewMessage.CommittedVariableDraft({ name }))
			.on(
				"keydown",
				({ key }) => (key === "Enter" ? ViewMessage.CommittedVariableDraft({ name }) : undefined),
				{
					preventDefault: true,
				},
			),
	)
}

const Control = (h: H, options: VariablesOptions, variable: Variable) => {
	const resolved = options.values[variable.name]
	if (variable.type === "textbox")
		return TextboxControl(h, variable, resolved?.value ?? "", options.drafts[variable.name])
	const source = optionsSourceOf(options.orgId, variable, options.window)
	return VariableChip(h, {
		key: `dashboard-variable-${variable.name}`,
		props: {
			variable,
			request:
				source._tag === "Query" && options.window !== null
					? { key: source.key, window: options.window }
					: null,
			value: resolved === undefined ? null : { value: resolved.value, isAll: resolved.isAll },
			options: options.optionsByName[variable.name] ?? NO_OPTIONS,
		},
		onEmit: (event) =>
			VariableChipEvents.match(event, {
				ReadOptions: ({ result }) => ViewMessage.ReadVariableOptions({ name: variable.name, result }),
				PickedValue: ({ value }) => ViewMessage.PickedVariable({ name: variable.name, value }),
			}),
	})
}

/** Nothing on a board without variables outside edit mode. */
export const VariableSelects = (h: H, options: VariablesOptions) => {
	const { variables } = options
	if (variables.length === 0 && !options.canManage) return null
	return HStack(h, {
		gap: "2",
		align: "center",
		wrap: true,
		className: "max-h-24 overflow-y-auto border-t border-border-subtle pt-3",
	}).children(
		...Arr.map(variables, (variable) => Control(h, options, variable)),
		options.canManage &&
			Button(h, { variant: "ghost-muted", size: "sm" }, [
				Icon(h, "PlusIcon").attr("data-icon", "inline-start"),
				variables.length === 0 ? "Variable" : "Manage",
			])
				.attr(
					"aria-label",
					variables.length === 0 ? "Add dashboard variable" : "Manage dashboard variables",
				)
				.on("click", ViewMessage.ClickedManageVariables()),
	)
}
