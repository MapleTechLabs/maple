import type { Lang } from "@maple/views/lib/highlight"
import { Array as Arr, Option, Schema, String as Str } from "effect"
import * as CopyButton from "@maple/views/kit/copy-button.helpers"
import { ToolId } from "./tool-marks"

// An install as data: per tool, the files to save and the commands that carry the key. One view draws
// every recipe the same way (the collector dialog, a Kubernetes source), with the key masked until revealed.

/** A run of hint text; `{ code }` shows as inline code. */
export type HintPart = string | Readonly<{ code: string }>

export type RecipeStep =
	| Readonly<{
			_tag: "File"
			/** Unique across the recipes shown together: it keys the step's copy button and fold. */
			id: string
			name: string
			lang: Lang
			text: string
			hint?: ReadonlyArray<HintPart>
	  }>
	| Readonly<{
			_tag: "Command"
			id: string
			title: string
			hint?: ReadonlyArray<HintPart>
			/** The command with the key in it. */
			build: (key: string) => string
	  }>

export type InstallRecipe = Readonly<{ tool: ToolId; steps: ReadonlyArray<RecipeStep> }>

export const fileStep = (step: Omit<Extract<RecipeStep, { _tag: "File" }>, "_tag">): RecipeStep => ({
	_tag: "File",
	...step,
})

export const commandStep = (step: Omit<Extract<RecipeStep, { _tag: "Command" }>, "_tag">): RecipeStep => ({
	_tag: "Command",
	...step,
})

const MASK = Str.repeat(20)("•")

/** A key as it shows masked: its type prefix (`maple_sk_`), then dots. */
export const maskSecret = (key: string): string => {
	const prefix = /^[a-z]+_[a-z]+_/.exec(key)?.[0]
	return `${prefix ?? ""}${MASK}`
}

/** Stands in for a key that can no longer be shown, from the prefix stored with it. */
export const maskedSecret = (prefix: string | null): string => `${prefix ?? ""}${MASK}`

export const Model = Schema.Struct({
	/** The picked tool; one the recipes shown lack falls back to their first. */
	method: Schema.NullOr(ToolId),
	isRevealed: Schema.Boolean,
	/** The files shown whole; the others show their first lines. */
	openFiles: Schema.Array(Schema.String),
	copies: Schema.Record(Schema.String, CopyButton.Model),
})

export type Model = typeof Model.Type

/** The recipe the picker points at. */
export const selectedRecipe = (
	model: Model,
	recipes: ReadonlyArray<InstallRecipe>,
): InstallRecipe | undefined =>
	Option.getOrElse(
		Arr.findFirst(recipes, (recipe) => recipe.tool === model.method),
		() => recipes[0],
	)

/**
 * The key the commands carry. `masked` is what shows until revealed; without it the key shows as is
 * (a token shown once, or one already masked for good).
 */
export type RecipeKey = Readonly<{
	isLoading: boolean
	value: string
	masked?: string | undefined
	/** Why there is no key (the read failed): commands that need it show this instead. */
	unavailable?: string | undefined
}>
