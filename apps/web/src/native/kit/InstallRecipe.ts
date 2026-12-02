// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema } from "effect"
import type { HintPart, InstallRecipe, RecipeKey, RecipeStep } from "../../page/kit/install-recipe"
import { ToolId } from "../../page/kit/tool-marks"
import { CodeBlock } from "./CodeBlock"
import { MethodPicker } from "./MethodPicker"
import { SetupStep, SetupSteps } from "./SetupSteps"

// An install as data (Effect UI), as `page/kit/install-recipe`: per tool, the files to save and the
// commands that carry the key, masked until revealed. The parent keeps `RecipeState`.

export const RecipeState = Schema.Struct({
	/** The picked tool; one the recipes shown lack falls back to their first. */
	method: Schema.NullOr(ToolId),
	isRevealed: Schema.Boolean,
	/** The files shown whole; the others show their first lines. */
	openFiles: Schema.Array(Schema.String),
})
export type RecipeState = typeof RecipeState.Type

export const initRecipe = (): RecipeState => ({ method: null, isRevealed: false, openFiles: [] })

/** A file opened or folded again. */
export const toggledFile = (state: RecipeState, id: string): RecipeState => ({
	...state,
	openFiles: Arr.contains(state.openFiles, id)
		? Arr.filter(state.openFiles, (open) => open !== id)
		: [...state.openFiles, id],
})

export const selectedRecipe = (
	state: RecipeState,
	recipes: ReadonlyArray<InstallRecipe>,
): InstallRecipe | undefined =>
	Option.getOrElse(
		Arr.findFirst(recipes, (recipe) => recipe.tool === state.method),
		() => recipes[0],
	)

export type InstallRecipeOptions<M> = Readonly<{
	state: RecipeState
	recipes: ReadonlyArray<InstallRecipe>
	key: RecipeKey
	onMethod: (method: ToolId) => M
	onToggleReveal: M
	onToggleFile: (id: string) => M
	/** Sits under each command that carries the key. */
	keyNote?: ReadonlyArray<View.Content<M> | string> | undefined
	pickerLabel?: string | undefined
	/** How many lines a file shows until opened. */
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

const Step = <M>(h: Html.H<M>, options: InstallRecipeOptions<M>, step: RecipeStep) => {
	const hint = step.hint === undefined ? undefined : hintOf(h, step.hint)
	if (step._tag === "File")
		return SetupStep(h, { title: ["Save this as ", InlineCode(h).children(step.name)], hint }, [
			CodeBlock(h, {
				code: step.text,
				fileName: step.name,
				scrollLabel: step.name,
				lang: step.lang,
				copyKey: step.id,
				fold: {
					isOpen: Arr.contains(options.state.openFiles, step.id),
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
					copyKey: step.id,
					actions: canReveal ? [RevealButton(h, options)] : undefined,
				}),
		...(options.keyNote === undefined
			? []
			: [Typography(h, { size: "xs", tone: "muted", as: "p" }).children(...options.keyNote)]),
	])
}

/** The picker (with two recipes or more) and the picked recipe's steps. */
export const InstallRecipeView = <M>(h: Html.H<M>, options: InstallRecipeOptions<M>) => {
	const recipe = selectedRecipe(options.state, options.recipes)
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
		SetupSteps(h).children(...Arr.map(recipe.steps, (step) => Step(h, options, step))),
	]
}
