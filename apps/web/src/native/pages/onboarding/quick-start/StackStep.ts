// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The stack step (languages and platforms) and its preview of what the picks fill in Maple. */
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { ChoiceCard, choiceCheckClass } from "@maple/views/kit/ChoiceCard"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Heading } from "@maple/views/kit/Heading"
import { Icon } from "@maple/views/kit/Icon"
import { DividedList } from "@maple/views/kit/Rule"
import { SearchInput } from "@maple/views/kit/SearchInput"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { eyebrowVariants } from "@maple/views/ui/eyebrow"
import { Array as Arr, String as Str } from "effect"
import { ONBOARDING_INTENTS } from "../../../../page/onboarding/onboarding-intent"
import {
	filledSurfaces,
	searchLanguages,
	STACK_LANGUAGES,
	STACK_PLATFORM_IDS,
	STACK_PLATFORMS,
	type StackItem,
} from "../../../../page/onboarding/onboarding-stack"
import type { QuickStartState } from "../../../../page/onboarding/quick-start-state"
import { PixelGlyph, type PixelGlyphName } from "../../../kit/OptionCard"
import { QuickStartMessage } from "./messages"
import { STEP_BODY_CLASS, StepFooter } from "./Shell"

type H = Html.H<QuickStartMessage>

/** A compact pick: one line of label and description, so the whole stack fits on a laptop screen. */
const StackCard = (h: H, item: StackItem, isChecked: boolean, onChange: QuickStartMessage) =>
	ChoiceCard(
		h,
		{ type: "checkbox", isChecked, label: item.label, onChange, className: "items-center gap-3 p-3" },
		[
			HStack(h, { align: "center", justify: "center", as: "span", className: "size-7 shrink-0" })
				.attr("aria-hidden", "true")
				.children(Icon(h, item.icon, { size: 18 })),
			VStack(h, { shrink: true, grow: true, as: "span" }).children(
				Typography(h, { size: "sm", weight: "medium", truncate: true }).children(item.label),
				Typography(h, { size: "xs", tone: "muted", truncate: true }).children(item.description),
			),
			h.span
				.attrs({ "aria-hidden": "true", class: choiceCheckClass(isChecked) })
				.children(isChecked && Icon(h, "CheckIcon", { size: 12 })),
		],
	)

const STACK_GRID_CLASS = "grid gap-2 sm:grid-cols-2 xl:grid-cols-3"

const EdgeBlur = (h: H, edge: "top" | "bottom") =>
	h.div
		.attrs({ "aria-hidden": "true", class: `edge-scroll__edge edge-scroll__edge--${edge}` })
		.children(h.span, h.span, h.span)

/** Three rows of cards show; the rest scroll, and the search narrows them. */
const LanguageGroup = (h: H, state: QuickStartState, query: string) => {
	const { languages } = state.stack
	const matches = searchLanguages(query)
	const card = (language: (typeof matches)[number]) =>
		StackCard(
			h,
			STACK_LANGUAGES[language],
			languages.includes(language),
			QuickStartMessage.ToggledLanguage({ language }),
		)
	return h.fieldset.class("flex min-w-0 flex-col gap-3").children(
		h.legend.class("sr-only").children("Your code"),
		HStack(h, { gap: "4", justify: "between" }).children(
			Eyebrow(h, { variant: "label" }, ["Your code"]).attr("aria-hidden", "true"),
			SearchInput(h, {
				id: "stack-language-search",
				value: query,
				placeholder: "Search languages…",
				ariaLabel: "Search languages",
				onInput: (value) => QuickStartMessage.ChangedLanguageQuery({ query: value }),
				onClear: QuickStartMessage.ChangedLanguageQuery({ query: "" }),
				className: "w-56",
			}),
		),
		matches.length === 0
			? VStack(h, { gap: "3", className: "h-[14rem]" }).children(
					Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
						`Nothing called "${Str.trim(query)}" yet. Any OpenTelemetry SDK works with Maple:`,
					),
					h.div.class(STACK_GRID_CLASS).children(card("otel")),
				)
			: h.div.class("edge-scroll -m-1").children(
					matches.length > 9 && EdgeBlur(h, "top"),
					h.div
						// The fourth row peeks out to show it scrolls; padded so a focused card's ring is not clipped.
						.class(
							cn(
								STACK_GRID_CLASS,
								"edge-scroll__box h-[14rem] content-start overflow-y-auto overscroll-contain p-1",
							),
						)
						.children(...Arr.map(matches, card)),
					matches.length > 9 && EdgeBlur(h, "bottom"),
				),
	)
}

const PlatformGroup = (h: H, state: QuickStartState) =>
	h.fieldset
		.class("flex min-w-0 flex-col gap-3")
		.children(
			h.legend.class(cn("mb-3", eyebrowVariants({ variant: "label" }))).children("Where it runs"),
			h.div
				.class(STACK_GRID_CLASS)
				.children(
					...Arr.map(STACK_PLATFORM_IDS, (platform) =>
						StackCard(
							h,
							STACK_PLATFORMS[platform],
							state.stack.platforms.includes(platform),
							QuickStartMessage.ToggledPlatform({ platform }),
						),
					),
				),
		)

export const StackStep = (h: H, state: QuickStartState, query: string, hasPlan: boolean) => {
	const picked = state.stack.languages.length + state.stack.platforms.length
	return h.div
		.class(STEP_BODY_CLASS)
		.children(
			VStack(h, { gap: "2.5" }).children(
				Heading(h, { level: 1, variant: "display" }).children("What are you running?"),
				h.p
					.class("text-title leading-relaxed text-muted-foreground")
					.children(
						"Pick everything that applies. We set up just those, and you can add more later.",
					),
			),
			LanguageGroup(h, state, query),
			PlatformGroup(h, state),
			StepFooter(
				h,
				[
					...(picked === 0
						? [
								h.span
									.class("hidden text-sm text-muted-foreground sm:inline")
									.children("Not sure yet? You can skip this."),
							]
						: []),
					Button(h, { size: "lg", variant: picked === 0 ? "outline" : "default" }, [
						picked === 0 ? "Skip for now" : "Continue",
						Icon(h, "ArrowRightIcon", { size: 16 }),
					]).on("click", QuickStartMessage.ClickedContinue({ step: "stack" })),
				],
				hasPlan ? null : "plan",
			),
		)
}

const INTENT_GLYPH = {
	traces: "square-activity-chart",
	logs: "file",
	metrics: "chart-bar-trend-up",
	errors: "triangle-warning",
	replays: "film",
	service_map: "nodes-3",
	infrastructure: "layers-3",
	alerts: "bell",
} as const satisfies Record<keyof typeof ONBOARDING_INTENTS, PixelGlyphName>

type Surface = ReturnType<typeof filledSurfaces>[number]

const SurfaceRow = (h: H, surface: Surface) =>
	HStack(h, { align: "center", as: "li", className: "gap-3.5 px-4 py-3" }).children(
		PixelGlyph(h, INTENT_GLYPH[surface.intent], true),
		VStack(h, { gap: "0.5", shrink: true, grow: true }).children(
			Typography(h, { size: "sm", weight: "medium" }).children(
				ONBOARDING_INTENTS[surface.intent].label,
			),
			Typography(h, { size: "xs", tone: "muted" }).children(ONBOARDING_INTENTS[surface.intent].title),
		),
		surface.sources.length === 0
			? Typography(h, { size: "2xs", tone: "muted", className: "shrink-0" }).children("On everything")
			: HStack(h, { gap: "1", as: "span", className: "shrink-0" })
					.attr(
						"title",
						Arr.join(
							Arr.map(surface.sources, (source) => source.label),
							", ",
						),
					)
					.children(
						...Arr.map(surface.sources, (source) =>
							HStack(h, {
								align: "center",
								justify: "center",
								as: "span",
								className: "size-6 rounded-sm border border-border",
							}).children(Icon(h, source.icon, { size: 12 })),
						),
					),
	)

/** What the picks fill in Maple, each surface with the picks behind it. */
export const StackPreview = (h: H, orgName: string, state: QuickStartState) => {
	const surfaces = filledSurfaces(state.stack)
	return VStack(h, { gap: "4" }).children(
		VStack(h, { gap: "1" }).children(
			Eyebrow(h, { variant: "label" }, [`What ${orgName} gets`]),
			h.span
				.class("font-display text-xl font-semibold")
				.children(
					surfaces.length === 0 ? "Nothing picked yet" : `${surfaces.length} places light up`,
				),
		),
		surfaces.length === 0
			? h.p
					.class(
						"rounded-md border border-dashed border-border px-4 py-8 text-center text-xs leading-relaxed text-muted-foreground",
					)
					.children("Pick a language or platform to see the pages it fills.")
			: DividedList(h, { as: "ul", className: "overflow-hidden bg-background" }).children(
					...Arr.map(surfaces, (surface) => SurfaceRow(h, surface)),
				),
	)
}
