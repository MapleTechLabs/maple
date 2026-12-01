// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import { Html } from "@effect/ui/html"
import { Array as Arr, Layer, Record as Rec, Schema } from "effect"
import { describe, expect, it } from "vitest"
import { componentHtml, effectUiHtml, firstDifference, foldkitHtml } from "../parity/render"
import { icon } from "../ui/icon"
import { init, type Message, type Model } from "../ui/select"
import { type ViewInputs, view } from "../ui/select-view"
import { Icon } from "./Icon"
import type { PopupPhase } from "./listbox-popup"
import {
	Select,
	type SelectEntry,
	type SelectModel,
	type SelectOption,
	type SelectPartsState,
	selectListAttributes,
	selectOptionAttributes,
	selectPopupAttributes,
	selectPortalAttributes,
	selectTriggerAttributes,
	SelectView,
	type SelectViewInputs,
	type SelectViewParts,
} from "./Select"

/** A part that sets what the real one sets, without its handlers, ref or mount (none of them is markup). */
const standIn =
	<Tag extends string, Args extends ReadonlyArray<unknown>>(
		attributes: (...args: Args) => Readonly<Record<string, string | undefined>>,
	): View.Part<Tag, Args> =>
	(builder, ...args) =>
		Arr.reduce(
			Rec.toEntries(attributes(...args)),
			// An attribute set to `undefined` is not drawn: this only types the start of the chain.
			builder.attr("data-stand-in", undefined),
			(element, [name, value]) => element.attr(name, value),
		)

/** `Select`'s parts for a given Model, as stand-ins. */
const standInParts = (state: SelectPartsState): SelectViewParts => ({
	...state,
	trigger: standIn(() => selectTriggerAttributes(state)),
	portal: standIn(() => selectPortalAttributes(state)),
	popup: standIn(() => selectPopupAttributes(state)),
	list: standIn(() => selectListAttributes(state)),
	option: standIn((index: number, option: SelectOption) => selectOptionAttributes(state, index, option)),
})

const ID = "env"

const ENTRIES: ReadonlyArray<SelectEntry> = [
	{
		_tag: "Group",
		label: "Deployed",
		items: [
			{ value: "production", label: "Production" },
			{ value: "staging", label: "Staging", title: "The staging cluster" },
		],
	},
	{ _tag: "Separator" },
	{ _tag: "Item", item: { value: "development", label: "Development" } },
	{ _tag: "Item", item: { value: "retired", label: "Retired", isDisabled: true } },
]

const LABELLED: ReadonlyArray<SelectEntry> = [
	{ _tag: "Group", label: "Environment", isSelectLabel: true, items: [{ value: "a", label: "A" }] },
	{ _tag: "Item", item: { value: "b", label: "B" } },
]

type State = Readonly<{
	value: string
	phase: PopupPhase
	highlighted?: number | null
	isAlignedWithTrigger?: boolean
	side?: "top" | "bottom"
	align?: "start" | "end"
	scrollArrows?: Readonly<{ up: boolean; down: boolean }>
}>

/** The Foldkit Model in the same state: the phase as its open flag and Animation status. */
const foldkitModel = (state: State): Model => {
	const isOpen = state.phase === "starting" || state.phase === "open"
	const base = init(ID, { value: state.value, selectedIndex: null, isOpen })
	const model: Model = {
		...base,
		highlighted: state.highlighted ?? null,
		isAlignedWithTrigger: state.isAlignedWithTrigger ?? true,
		side: state.side ?? "bottom",
		align: state.align ?? "start",
		scrollArrows: state.scrollArrows ?? { up: false, down: false },
		animation: {
			...base.animation,
			transitionState:
				state.phase === "starting"
					? "EnterStart"
					: state.phase === "ending"
						? "LeaveAnimating"
						: "Idle",
		},
	}
	return model
}

const effectUiModel = (state: State): SelectModel => ({
	phase: state.phase,
	generation: 1,
	side: state.side ?? "bottom",
	align: state.align ?? "start",
	highlighted: state.highlighted ?? null,
	isAlignedWithTrigger: state.isAlignedWithTrigger ?? true,
	scrollArrows: state.scrollArrows ?? { up: false, down: false },
})

type Inputs = Omit<SelectViewInputs<unknown>, "renderValue" | "renderItem" | "leading" | "entries"> &
	Readonly<{ hasLeading?: boolean; rendersContent?: boolean; entries?: ReadonlyArray<SelectEntry> }>

const parity = (state: State, inputs: Inputs) => {
	const { hasLeading, rendersContent, ...rest } = inputs
	const entries = inputs.entries ?? ENTRIES
	const want = foldkitHtml<Message>((h) => {
		const foldkitInputs: ViewInputs = {
			...rest,
			entries,
			toView: (parts) => h.main([], parts),
			leading: hasLeading === true ? [icon(h, "BoltIcon", { className: "size-3" })] : undefined,
			renderValue: rendersContent === true ? (value: string) => [h.strong([], [value])] : undefined,
			renderItem:
				rendersContent === true
					? (option: { label: string }) => [h.em([], [option.label]), " (env)"]
					: undefined,
		}
		return view(foldkitModel(state), foldkitInputs, h)
	})
	const got = effectUiHtml((h) => {
		const select = standInParts({ id: ID, value: state.value, ...effectUiModel(state) })
		return h.main.children(
			SelectView(h, select, {
				...rest,
				entries,
				leading: hasLeading === true ? [Icon(h, "BoltIcon", { className: "size-3" })] : undefined,
				renderValue:
					rendersContent === true ? (value: string) => [h.strong.children(value)] : undefined,
				renderItem:
					rendersContent === true
						? (option: { label: string }) => [h.em.children(option.label), " (env)"]
						: undefined,
			}),
		)
	})
	return Promise.all([want, got]).then(([foldkit, effectUi]) => firstDifference(foldkit, effectUi))
}

describe("select parity", () => {
	it("the closed trigger with its value, a placeholder, and each trigger input", async () => {
		const cases: ReadonlyArray<readonly [State, Inputs]> = [
			[{ value: "staging", phase: "closed" }, { ariaLabel: "Environment" }],
			[{ value: "unlisted", phase: "closed" }, { placeholder: "Pick one" }],
			[{ value: "unlisted", phase: "closed" }, {}],
			[
				{ value: "production", phase: "closed" },
				{
					size: "sm",
					className: "w-40",
					labelledBy: "env-label",
					describedBy: "env-help",
					isInvalid: true,
					hasLeading: true,
				},
			],
			[
				{ value: "staging", phase: "closed" },
				{ isDisabled: true, size: "lg" },
			],
			[{ value: "staging", phase: "closed" }, { rendersContent: true }],
		]
		for (const [state, inputs] of cases) {
			expect(await parity(state, inputs)).toBeNull()
		}
	})

	it("the open list over the trigger, with the selected, highlighted and disabled options", async () => {
		for (const highlighted of [null, 0, 1, 2]) {
			expect(
				await parity({ value: "staging", phase: "open", highlighted }, { ariaLabel: "Environment" }),
			).toBeNull()
		}
	})

	it("the open list below the trigger, flipped, with both scroll arrows", async () => {
		expect(
			await parity(
				{
					value: "development",
					phase: "open",
					isAlignedWithTrigger: false,
					side: "top",
					align: "end",
					scrollArrows: { up: true, down: true },
				},
				{ ariaLabel: "Environment" },
			),
		).toBeNull()
		expect(
			await parity(
				{ value: "development", phase: "open", scrollArrows: { up: false, down: true } },
				{ alignItemWithTrigger: false },
			),
		).toBeNull()
	})

	it("the enter and exit transitions, and rendered item content", async () => {
		expect(await parity({ value: "staging", phase: "starting" }, {})).toBeNull()
		expect(await parity({ value: "staging", phase: "ending" }, {})).toBeNull()
		expect(
			await parity({ value: "staging", phase: "open", highlighted: 1 }, { rendersContent: true }),
		).toBeNull()
	})

	it("a group whose label is the Select's own label", async () => {
		expect(await parity({ value: "a", phase: "open" }, { entries: LABELLED })).toBeNull()
		expect(await parity({ value: "b", phase: "closed" }, { entries: LABELLED })).toBeNull()
	})
})

const HostProps = Schema.Struct({ value: Schema.String, initialOpen: Schema.Boolean })

/** The real headless `Select` drawn by `SelectView`, as a page places it. */
const Host = Html.component({
	name: "SelectHost",
	props: HostProps,
	model: Schema.Struct({}),
	message: Schema.Never,
}).make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) =>
		Select(h, {
			props: { id: ID, value: h.props.value, entries: ENTRIES, initialOpen: h.props.initialOpen },
			view: (select) =>
				h.main.children(SelectView(h, select, { entries: ENTRIES, ariaLabel: "Environment" })),
		}),
})

describe("select parts parity", () => {
	it("the real component's parts, closed and opened at mount", async () => {
		for (const initialOpen of [false, true]) {
			const want = await foldkitHtml<Message>((h) =>
				view(
					init(ID, { value: "staging", selectedIndex: 1, isOpen: initialOpen }),
					{ entries: ENTRIES, ariaLabel: "Environment", toView: (parts) => h.main([], parts) },
					h,
				),
			)
			expect(await componentHtml(Host, { value: "staging", initialOpen }, Layer.empty)).toBe(want)
		}
	})
})
