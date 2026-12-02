// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A push source's setup (Effect UI), as `page/sources/kit/setup`: the OTLP endpoint and header, a
 * collector platform's install, and the platform's snippets behind tabs. The token shows only right
 * after a create or roll; the snippet tab and the install's picks are the panel's own.
 */
import { UiSchema } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { SourcePlatform } from "@maple/primitives"
import { CopyableField } from "@maple/views/kit/CopyableField"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Panel } from "@maple/views/kit/Panel"
import { VStack } from "@maple/views/kit/Stack"
import { TabsView } from "@maple/views/kit/Tabs"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, Schema } from "effect"
import { maskedSecret } from "../../../page/kit/install-recipe"
import { ToolId } from "../../../page/kit/tool-marks"
import { sourceRecipes, sourceSnippets } from "../../../page/sources/kit/snippets"
import { ingestUrl } from "../../../platform/ingest-url"
import { CodeBlock } from "../../kit/CodeBlock"
import { initRecipe, InstallRecipeView, RecipeState, toggleFile } from "../../kit/InstallRecipe"

export const SetupPanelProps = Schema.Struct({
	platform: SourcePlatform,
	name: Schema.String,
	/** The token, only right after a create or roll; `null` masks it from `keyPrefix`. */
	token: Schema.NullOr(Schema.String),
	keyPrefix: Schema.NullOr(Schema.String),
	/** Prefix for the copyable inputs' ids, unique on the page. */
	idPrefix: Schema.String,
	/** The connect flow: the snippets alone, without the endpoint and header panel or the roll note. */
	isCompact: Schema.optionalKey(Schema.Boolean),
	/** The snippet tabs' id seed, as the Foldkit setup's `Tabs.init({ idBase })`. */
	idBase: Schema.optionalKey(Schema.Number),
})
export type SetupPanelProps = typeof SetupPanelProps.Type

const Msg = UiSchema.TaggedEnum({
	SelectedSnippet: { value: Schema.String },
	PickedMethod: { method: ToolId },
	ToggledReveal: {},
	ToggledFile: { id: Schema.String },
})

export const SetupPanelDef = Html.component({
	name: "SetupPanel",
	props: SetupPanelProps,
	model: Schema.Struct({ snippet: Schema.NullOr(Schema.String), recipe: RecipeState }),
	message: Msg,
})

type Props = SetupPanelProps

/** The OTLP endpoint and the header, for a sender set up by hand. */
const Reference = <M>(h: Html.H<M>, props: Props, shown: string) =>
	Panel(h, { padded: true, className: "gap-3" }).children(
		VStack(h, { gap: "1.5" }).children(
			Eyebrow(h, {}, ["OTLP endpoint"]),
			CopyableField(h, {
				id: `${props.idPrefix}-endpoint`,
				value: ingestUrl,
				copyLabel: "OTLP endpoint",
			}),
		),
		VStack(h, { gap: "1.5" }).children(
			Eyebrow(h, {}, ["Header"]),
			props.token === null
				? h.div
						.class(
							"bg-surface-sunken text-muted-foreground rounded-md border px-3 py-2 font-mono text-xs",
						)
						.children("Authorization: Bearer ", shown)
				: CopyableField(h, {
						id: `${props.idPrefix}-header`,
						value: `Authorization: Bearer ${props.token}`,
						copyLabel: "Header",
					}),
		),
	)

export const setupPanelImpl = {
	init: ($) => $.set({ snippet: null, recipe: initRecipe() }),
	update: {
		SelectedSnippet: ($, { value }) => $.evolve({ snippet: value }),
		PickedMethod: ($, { method }) => $.evolve({ recipe: { ...$.model.recipe, method } }),
		ToggledReveal: ($) =>
			$.evolve({ recipe: { ...$.model.recipe, isRevealed: !$.model.recipe.isRevealed } }),
		ToggledFile: ($, { id }) => $.evolve({ recipe: toggleFile($.model.recipe, id) }),
	},
	view: (h, model) => {
		const props = h.props
		const shown = props.token ?? maskedSecret(props.keyPrefix ?? "maple_src_")
		const snippets = sourceSnippets(props.platform, shown, props.name)
		const snippet = Option.getOrElse(
			Arr.findFirst(snippets, (entry) => entry.id === model.snippet),
			() => snippets[0],
		)
		const isCompact = props.isCompact ?? false
		const recipes = sourceRecipes(props.platform)
		return VStack(h, { gap: "4" }).children(
			isCompact ? null : Reference(h, props, shown),
			...(recipes === null
				? []
				: InstallRecipeView(h, {
						state: model.recipe,
						recipes,
						key: { isLoading: false, value: shown },
						idPrefix: `${props.idPrefix}-recipe`,
						onMethod: (method) => Msg.PickedMethod({ method }),
						onToggleReveal: Msg.ToggledReveal(),
						onToggleFile: (id) => Msg.ToggledFile({ id }),
					})),
			snippet === undefined
				? null
				: VStack(h, { gap: "2" }).children(
						snippets.length > 1
							? TabsView(h, {
									key: `${props.idPrefix}-snippet-tabs`,
									idBase: props.idBase ?? 60,
									values: Arr.map(snippets, (entry) => entry.id),
									selected: snippet.id,
									variant: "underline",
									labels: Arr.map(snippets, (entry) => entry.label),
									panel: () => undefined,
									onSelect: (value) => Msg.SelectedSnippet({ value }),
								})
							: null,
						CodeBlock(h, {
							code: snippet.code,
							language: snippets.length > 1 ? snippet.language : snippet.label,
							lang: snippet.language,
							copyKey: `${props.idPrefix}-code`,
						}),
					),
			props.token === null && !isCompact
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						"The token is only shown when the source is created or rolled. Roll it to get a new one.",
					)
				: null,
		)
	},
} satisfies Parameters<typeof SetupPanelDef.make>[0]

export const SetupPanel = SetupPanelDef.make(setupPanelImpl)
