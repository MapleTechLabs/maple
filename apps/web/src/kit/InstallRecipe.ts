// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * An install as data, drawn (Effect UI) as `page/kit/install-recipe`: the tool picker when there is
 * more than one recipe, then the picked recipe's steps, the key masked until revealed. The caller
 * holds the picked tool, the reveal and the open files; each block's copy button owns its status.
 */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Schema, Option } from "effect"
import {
	type HintPart,
	type InstallRecipe,
	type RecipeKey,
	type RecipeStep,
	selectedRecipe,
} from "./install-recipe"
import { ToolId } from "./tool-marks"
import { CodeBlock } from "./CodeBlock"
import { MethodPicker } from "./MethodPicker"
import { SetupStep, SetupSteps } from "./SetupSteps"

/** What the caller keeps of a recipe: the picked tool, the reveal and the files shown whole. */
export const RecipeState = Schema.Struct({
	method: Schema.NullOr(ToolId),
	isRevealed: Schema.Boolean,
	openFiles: Schema.Array(Schema.String),
})
export type RecipeState = typeof RecipeState.Type

export const initRecipe = (): RecipeState => ({ method: null, isRevealed: false, openFiles: [] })

/** `id`'s file opened or closed. */
export const toggleFile = (state: RecipeState, id: string): RecipeState => ({
	...state,
	openFiles: state.openFiles.includes(id)
		? Arr.filter(state.openFiles, (open) => open !== id)
		: [...state.openFiles, id],
})

export type InstallRecipeOptions<M> = Readonly<{
	state: RecipeState
	recipes: ReadonlyArray<InstallRecipe>
	key: RecipeKey
	/** Keys the blocks' copy buttons, unique on the page. */
	idPrefix: string
	onMethod: (method: ToolId) => M
	onToggleReveal: M
	onToggleFile: (id: string) => M
	/** Sits under each command that carries the key. */
	keyNote?: ReadonlyArray<View.Content<M> | string> | undefined
	pickerLabel?: string | undefined
	foldLines?: number | undefined
}>

const hintOf = <M>(h: Html.H<M>, parts: ReadonlyArray<HintPart>) =>
	Arr.map(parts, (part) => (typeof part === "string" ? part : InlineCode(h).children(part.code)))

const RevealButton = <M>(h: Html.H<M>, options: InstallRecipeOptions<M>) => {
	const label = options.state.isRevealed ? "Hide key" : "Reveal key"
	return Button(h, { variant: "ghost", size: "xs" }, [Icon(h, "EyeIcon", { size: 12 }), label])
		.attr("aria-label", label)
		.on("click", options.onToggleReveal)
}

const StepView = <M>(h: Html.H<M>, options: InstallRecipeOptions<M>, step: RecipeStep) => {
	const hint = Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(step.hint), (hint) => hintOf(h, hint)),
	)
	const copyKey = `${options.idPrefix}-${step.id}`
	if (step._tag === "File")
		return SetupStep(h, { title: ["Save this as ", InlineCode(h).children(step.name)], hint }, [
			CodeBlock(h, {
				code: step.text,
				fileName: step.name,
				scrollLabel: step.name,
				lang: step.lang,
				copyKey,
				fold: {
					isOpen: options.state.openFiles.includes(step.id),
					lines: options.foldLines ?? 12,
					onToggle: options.onToggleFile(step.id),
				},
			}),
		])
	const { key } = options
	const canReveal = key.masked !== undefined
	const isShown = !canReveal || options.state.isRevealed
	if (key.unavailable !== undefined)
		return SetupStep(h, { title: [step.title], hint }, [
			Alert(h, { size: "sm", role: "status" }).children(AlertDescription(h).children(key.unavailable)),
		])
	return SetupStep(h, { title: [step.title], hint }, [
		key.isLoading
			? Skeleton(h, { className: "h-16 w-full" })
			: CodeBlock(h, {
					code: step.build(isShown ? key.value : (key.masked ?? key.value)),
					copyValue: step.build(key.value),
					language: "shell",
					lang: "shell",
					secret: isShown,
					scrollLabel: step.title,
					copyKey,
					actions: canReveal ? [RevealButton(h, options)] : undefined,
				}),
		...(options.keyNote === undefined
			? []
			: [Typography(h, { size: "xs", tone: "muted", as: "p" }).children(...options.keyNote)]),
	])
}

/** The picker (with two recipes or more) and the picked recipe's steps. */
export const InstallRecipeView = <M>(h: Html.H<M>, options: InstallRecipeOptions<M>) => {
	const recipe = selectedRecipe({ ...options.state, copies: {} }, options.recipes)
	if (recipe === undefined) return []
	return [
		...(options.recipes.length > 1
			? [
					MethodPicker(h, {
						label: options.pickerLabel ?? "Install with",
						methods: Arr.map(options.recipes, (entry) => entry.tool),
						value: recipe.tool,
						onChange: options.onMethod,
					}),
				]
			: []),
		SetupSteps(h).children(...Arr.map(recipe.steps, (step) => StepView(h, options, step))),
	]
}
