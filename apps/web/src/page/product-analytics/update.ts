import { FUNNEL_MAX_STEPS, FUNNEL_POPULATION_FILTER_FIELDS, FunnelBreakdownBy } from "@maple/query-model"
import { Array as Arr, Option, Result, Schema, Struct } from "effect"
import { Command } from "foldkit"
import * as Chart from "@maple/views/charts/chart"
import * as Keyed from "@maple/views/data/keyed"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import * as FilterSections from "@maple/views/ui/filters/filter-sections"
import * as Select from "@maple/views/ui/select"
import { toggleFilterValue } from "../analytics/filters"
import type { Resources } from "../../platform/resources"
import { AppRoute, hrefOf } from "../../route"
import { type PageContext, PageOutMessage, type PageReturn } from "../contract"
import { Breakdowns } from "../kit/analytics-filter-rail"
import {
	applyAnchorEdit,
	applyStepEdit,
	type StepEdit,
	type StepScope,
	stepComboUpdate,
	stepEditOf,
} from "../kit/funnel-steps"
import { routeWindowStep, snapModeOf } from "../kit/route-window"
import type { PresetValue } from "../kit/time-controls"
import * as TimeRangePicker from "../kit/time-range-picker"
import { CompleteReloadSpin, ResolveWindow, WaitForTypingPause } from "./command"
import { draftFromFunnelStep } from "../dashboards/widget/funnel-filters"
import {
	anchorNameOf,
	hasStepFilter,
	pathsOf,
	type Search,
	toAnchor,
	toFunnelStep,
	withParsedFilter,
} from "./definition"
import { FilterKey, Message, type RequestMode, SlotName } from "./message"
import { AttributeKeyRow, EventRow, FunnelGroupRow, FunnelRow, type Model, PageRow, PathsRow } from "./model"
import { requestSlots } from "./requests"

type Return = PageReturn<Model, Message>
type Cmd = Command.Command<Message, never, Resources>

export const DEFAULT_PRESET: PresetValue = "1w"

const SLOT_SCHEMAS = {
	breakdowns: Breakdowns,
	events: Schema.Array(EventRow),
	previousEvents: Schema.Array(EventRow),
	funnel: Schema.Array(FunnelRow),
	previousFunnel: Schema.Array(FunnelRow),
	funnelBreakdown: Schema.Array(FunnelGroupRow),
	attributeKeys: Schema.Array(AttributeKeyRow),
	userPropertyKeys: Schema.Array(AttributeKeyRow),
	groupPropertyKeys: Schema.Array(AttributeKeyRow),
	pages: Schema.Array(PageRow),
	paths: Schema.Array(PathsRow),
} satisfies Record<SlotName, Schema.Top>

const decodeFailure: LoadFailure = toLoadFailure("Couldn't read the response")

/** Folds an answer into every slot that asked under its key, decoded with that slot's schema. */
const settleSlots = (model: Model, key: string, result: Result.Result<unknown, LoadFailure>): Model =>
	Arr.reduce(SlotName.literals, model, (next, name) => {
		if (next[name].key !== key) return next
		const decoded = Result.match(result, {
			onFailure: (failure) => Result.fail(failure),
			onSuccess: (value) =>
				Option.match(Schema.decodeUnknownOption(SLOT_SCHEMAS[name])(value), {
					onNone: () => Result.fail(decodeFailure),
					onSome: (data) => Result.succeed(data),
				}),
		})
		const slot: Keyed.Keyed<unknown, LoadFailure> = next[name]
		return { ...next, [name]: Keyed.accept(slot, key, decoded) }
	})

const resolveCommand = (model: Model, context: PageContext, mode: RequestMode): Cmd =>
	ResolveWindow({
		mode,
		startTime: model.search.startTime,
		endTime: model.search.endTime,
		preset: model.search.timePreset ?? DEFAULT_PRESET,
		timeZone: context.timeZone,
	})

const searchHref = (search: Search) => hrefOf(AppRoute.ProductAnalytics({ search }))

/**
 * Goes to `search`. A new definition (a row's Funnel) replaces the drafts; the drafts' own (a blank
 * Page anchor the URL leaves out) keeps them. Either way a pending typing pause is cancelled.
 */
const navigate = (model: Model, search: Search, isReplace = false, isNewDefinition = false): Return => {
	const committed = committedOf(search)
	const drafts =
		!isNewDefinition && committed === committedOf(withDrafts(model)) ? { committed } : draftsOf(search)
	return {
		model: {
			...model,
			...drafts,
			typingVersion: model.typingVersion + 1,
			navigatedTo: searchHref(search),
		},
		outMessage: PageOutMessage.RequestedNavigation({ url: searchHref(search), isReplace }),
	}
}

const withRequests = (model: Model, context: PageContext, mode: Keyed.RequestMode): Return =>
	model.window === null ? { model } : requestSlots(model, context, model.window, mode)

// The step drafts. The URL holds the definition that runs; the drafts hold what is being edited.

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown))

/** The steps and anchor a search carries, as one comparable string. */
const committedOf = (search: Search): string =>
	encodeJson({ steps: search.steps ?? [], anchor: search.anchor ?? null })

const draftsOf = (search: Search): Pick<Model, "steps" | "anchor" | "committed"> => ({
	steps: Arr.map(search.steps ?? [], draftFromFunnelStep),
	anchor: pathsOf(search).anchor,
	committed: committedOf(search),
})

/** The search with the drafts written in, so a tab or filter change carries what is being typed. */
export const withDrafts = (model: Model): Search => {
	const steps = Arr.map(model.steps, toFunnelStep)
	const anchor = toAnchor(model.anchor)
	return {
		...model.search,
		steps: steps.length === 0 ? undefined : steps,
		anchor: anchorNameOf(anchor) === "" ? undefined : anchor,
	}
}

/** The drafts written to the URL (replacing the entry: each edit is not a Back step). */
const commit = (model: Model): Return => navigate(model, withDrafts(model), true)

const applyEdit = (model: Model, scope: StepScope, edit: StepEdit): Model =>
	scope === "funnel"
		? {
				...model,
				steps: Arr.map(applyStepEdit(model.steps, edit, FUNNEL_MAX_STEPS), withParsedFilter),
			}
		: { ...model, anchor: applyAnchorEdit(model.anchor, edit) }

/** A typed value waits for a pause before it runs; anything picked runs now. */
const edited = (model: Model, scope: StepScope, edit: StepEdit, isTyping: boolean): Return => {
	const next = applyEdit(model, scope, edit)
	if (!isTyping) return commit(next)
	const typingVersion = next.typingVersion + 1
	return { model: { ...next, typingVersion }, commands: [WaitForTypingPause({ version: typingVersion })] }
}

const lift = <A>(
	model: Model,
	commands: ReadonlyArray<Command.Command<A, never, Resources>> | undefined,
	wrap: (inner: A) => Message,
	patch: Partial<Model>,
): Return & { readonly commands: NonNullable<Return["commands"]> } => ({
	model: { ...model, ...patch },
	commands: Command.mapMessages(commands ?? [], wrap),
})

/** `onClearFilters`: the window, the tab and the definitions stay; the filters go. */
const clearedFilters = (search: Search): Search => Struct.omit(search, FUNNEL_POPULATION_FILTER_FIELDS)

/** The rail speaks every analytics filter; this page keeps the population ones. */
const decodeFilterKey = Schema.decodeUnknownOption(FilterKey)

const withFilter = (search: Search, key: FilterKey, value: string | undefined): Search => ({
	...search,
	[key]: value === "" ? undefined : value,
})

/** The breakdown select's id among the page's selects. */
export const BREAKDOWN_SELECT_ID = "funnel-breakdown"

const decodeBreakdown = Schema.decodeUnknownOption(FunnelBreakdownBy)

/** `""` clears the breakdown; anything that is not a dimension or `attribute:<key>` is ignored. */
const pickBreakdown = (model: Model, value: string): Return =>
	value === ""
		? navigate(model, { ...withDrafts(model), breakdown: undefined }, true)
		: Option.match(decodeBreakdown(value), {
				onNone: () => ({ model }),
				onSome: (breakdown) => navigate(model, { ...withDrafts(model), breakdown }, true),
			})

// ENTRY POINTS

export const init = (route: { readonly search: Search }, context: PageContext): Return => {
	const model: Model = {
		search: route.search,
		window: null,
		breakdowns: Keyed.idle(),
		events: Keyed.idle(),
		previousEvents: Keyed.idle(),
		funnel: Keyed.idle(),
		previousFunnel: Keyed.idle(),
		funnelBreakdown: Keyed.idle(),
		attributeKeys: Keyed.idle(),
		userPropertyKeys: Keyed.idle(),
		groupPropertyKeys: Keyed.idle(),
		pages: Keyed.idle(),
		paths: Keyed.idle(),
		...draftsOf(route.search),
		// A funnel that arrives with a filter shows its lines, and keeps them while one is retyped.
		showsStepFilters: hasStepFilter(Arr.map(route.search.steps ?? [], draftFromFunnelStep)),
		typingVersion: 0,
		navigatedTo: null,
		stepCombos: {},
		selects: {},
		eventsQuery: "",
		eventsKind: "all",
		failedFavicons: [],
		filterSections: FilterSections.init(),
		timePicker: TimeRangePicker.init("product-analytics-time-range"),
		chart: Chart.init(),
		refreshVersion: 0,
		isReloading: false,
	}
	return {
		model,
		commands: [
			resolveCommand(model, context, "Load"),
			Command.mapMessage(FilterSections.ReadRemembered(), (message) =>
				Message.GotFilterSectionsMessage({ message }),
			),
		],
	}
}

export const routeChanged = (
	model: Model,
	route: { readonly search: Search },
	context: PageContext,
): Return => {
	if (searchHref(model.search) === searchHref(route.search)) return { model }
	// A definition this page did not write (Back, a row's Funnel button) replaces the drafts. Any
	// other route change the page did not ask for (Back to another window) restarts a pending typing
	// pause, so a half-typed step lands in the entry now showing, once typing stops.
	const isOwn = searchHref(route.search) === model.navigatedTo
	const isNewDefinition = committedOf(route.search) !== model.committed
	const typingVersion = model.typingVersion + 1
	const drafts = isNewDefinition
		? { ...draftsOf(route.search), typingVersion }
		: isOwn
			? {}
			: { typingVersion }
	const withDefinition: Model = { ...model, ...drafts, search: route.search }
	const next: Model = {
		...withDefinition,
		showsStepFilters: withDefinition.showsStepFilters || hasStepFilter(withDefinition.steps),
	}
	const isAhead = !isNewDefinition && !isOwn && committedOf(withDrafts(next)) !== committedOf(route.search)
	const step = routeWindowStep(model.search, route.search, {
		resolve: (): Return => ({
			model: next,
			commands: [resolveCommand(next, context, snapModeOf(model.refreshVersion))],
		}),
		requestAll: (mode) => withRequests(next, context, mode),
	})
	return isAhead
		? { ...step, commands: [...(step.commands ?? []), WaitForTypingPause({ version: typingVersion })] }
		: step
}

export const contextChanged = (model: Model, context: PageContext): Return =>
	withRequests(model, context, "Load")

export const update = (model: Model, message: Message, context: PageContext): Return =>
	Message.match<Return>(message, {
		CompletedResolveWindow: ({ window, mode }) => withRequests({ ...model, window }, context, mode),
		CompletedFetch: ({ key, result }) => ({ model: settleSlots(model, key, result) }),
		ClickedReload: () => {
			const reloaded = { ...model, refreshVersion: model.refreshVersion + 1, isReloading: true }
			return {
				model: reloaded,
				commands: [
					resolveCommand(reloaded, context, "Refresh"),
					CompleteReloadSpin({ version: reloaded.refreshVersion }),
				],
			}
		},
		CompletedReloadSpin: ({ version }) =>
			version === model.refreshVersion ? { model: { ...model, isReloading: false } } : { model },
		ClickedResetTimeRange: () =>
			navigate(model, {
				...withDrafts(model),
				startTime: undefined,
				endTime: undefined,
				timePreset: DEFAULT_PRESET,
			}),
		ClickedRetry: ({ slot }) =>
			model.window === null ? { model } : requestSlots(model, context, model.window, "Refresh", [slot]),
		ToggledFilter: ({ key: raw, value }) =>
			Option.match(decodeFilterKey(raw), {
				onNone: () => ({ model }),
				onSome: (key) => {
					const current = model.search[key]
					return navigate(
						model,
						withFilter(withDrafts(model), key, toggleFilterValue(current, value)),
					)
				},
			}),
		ChangedFilter: ({ key: raw, value }) =>
			Option.match(decodeFilterKey(raw), {
				onNone: () => ({ model }),
				onSome: (key) => navigate(model, withFilter(withDrafts(model), key, value)),
			}),
		ClickedClearFilters: () => navigate(model, clearedFilters(withDrafts(model))),
		FailedFavicon: ({ host }) =>
			model.failedFavicons.includes(host)
				? { model }
				: { model: { ...model, failedFavicons: [...model.failedFavicons, host] } },
		ChangedEventsQuery: ({ value }) => ({ model: { ...model, eventsQuery: value } }),
		PickedEventsKind: ({ kind }) => ({ model: { ...model, eventsKind: kind } }),
		ClickedClearEventsFilters: () => ({ model: { ...model, eventsQuery: "", eventsKind: "all" } }),
		// A row's Funnel and a suggested funnel start over: nothing half-typed carries into them.
		ClickedStartFunnel: ({ step }) =>
			navigate(model, { ...withDrafts(model), tab: "funnels", steps: [step] }, false, true),
		ClickedStartPaths: ({ anchor }) => navigate(model, { ...withDrafts(model), tab: "paths", anchor }),
		ClickedSuggestedFunnel: ({ steps }) =>
			navigate(model, { ...withDrafts(model), tab: "funnels", steps }, false, true),
		ChangedStep: ({ scope, edit }) => edited(model, scope, edit, edit._tag === "ChangedText"),
		GotStepComboMessage: ({ id, message: inner }) => {
			const next = stepComboUpdate(model.stepCombos, id, inner, (m) =>
				Message.GotStepComboMessage({ id, message: m }),
			)
			const lifted: Model = { ...model, stepCombos: next.combos }
			if (Option.isNone(next.edit)) return { model: lifted, commands: next.commands }
			const step = edited(lifted, next.edit.value.scope, next.edit.value.edit, next.isTyping)
			return { ...step, commands: [...next.commands, ...(step.commands ?? [])] }
		},
		GotSelectMessage: ({ id, message: inner }) => {
			const next = Select.update(
				model.selects[id] ?? Select.init(id, { value: "", selectedIndex: null }),
				inner,
			)
			const lifted = lift(model, next.commands, (m) => Message.GotSelectMessage({ id, message: m }), {
				selects: { ...model.selects, [id]: next.model },
			})
			if (id === BREAKDOWN_SELECT_ID && next.outMessage !== undefined) {
				const picked = pickBreakdown(lifted.model, next.outMessage.value)
				return { ...picked, commands: [...(lifted.commands ?? []), ...(picked.commands ?? [])] }
			}
			const target =
				next.outMessage === undefined ? Option.none() : stepEditOf(id, next.outMessage.value)
			if (Option.isNone(target)) return lifted
			const step = edited(lifted.model, target.value.scope, target.value.edit, false)
			return { ...step, commands: [...(lifted.commands ?? []), ...(step.commands ?? [])] }
		},
		ToggledStepFilters: () => {
			if (!model.showsStepFilters && !hasStepFilter(model.steps))
				return { model: { ...model, showsStepFilters: true } }
			// Turning it off clears the filters, so nothing keeps narrowing a step out of sight.
			return commit({
				...model,
				showsStepFilters: false,
				steps: Arr.map(model.steps, (step) =>
					step.kind === "event" ? { kind: "event", eventName: step.eventName } : step,
				),
			})
		},
		SubmittedStepFilter: () => commit(model),
		PausedTyping: ({ version }) => (version === model.typingVersion ? commit(model) : { model }),
		PickedKeyBy: ({ keyBy }) => navigate(model, { ...withDrafts(model), keyBy }, true),
		PickedWindow: ({ seconds }) => navigate(model, { ...withDrafts(model), within: seconds }, true),
		PickedVariant: ({ variant }) => navigate(model, { ...withDrafts(model), view: variant }, true),
		PickedDirection: ({ direction }) => navigate(model, { ...withDrafts(model), direction }, true),
		PickedDepth: ({ depth }) => navigate(model, { ...withDrafts(model), depth }, true),
		PickedBranches: ({ branches }) => navigate(model, { ...withDrafts(model), branches }, true),
		GotFilterSectionsMessage: ({ message: inner }) => {
			const next = FilterSections.update(model.filterSections, inner)
			return lift(model, next.commands, (m) => Message.GotFilterSectionsMessage({ message: m }), {
				filterSections: next.model,
			})
		},
		GotTimePickerMessage: ({ message: inner }) => {
			const next = TimeRangePicker.update(model.timePicker, inner)
			const lifted = lift(model, next.commands, (m) => Message.GotTimePickerMessage({ message: m }), {
				timePicker: next.model,
			})
			if (next.outMessage === undefined || next.outMessage._tag === "RejectedRange") return lifted
			return {
				...navigate(lifted.model, {
					...withDrafts(lifted.model),
					...TimeRangePicker.searchPatchOf(next.outMessage),
				}),
				commands: lifted.commands,
			}
		},
		GotChartMessage: ({ message: inner }) => {
			const next = Chart.update(model.chart, inner)
			return lift(model, next.commands, (m) => Message.GotChartMessage({ message: m }), {
				chart: next.model,
			})
		},
	})
