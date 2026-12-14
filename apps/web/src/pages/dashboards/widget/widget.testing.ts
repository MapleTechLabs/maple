// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor opened in a test: a Story or an HtmlScene on a board, with the clock and grants answered. */
import type * as Policy from "@maple/domain/policy"
import { DashboardDocument } from "@maple/domain/http"
import { HtmlScene } from "effect/ui/html/testing"
import { Story } from "effect/ui/testing"
import { Array as Arr, Effect, Option, Schema } from "effect"
import type { Suggestion } from "./suggestions"
import type { AutocompleteSlots } from "../../../queries/rule-editor"
import { EDITOR, EDITOR_BOARD, WIDGET_NOW } from "../widget-states"
import type { Widget } from "./lowering"
import type { WidgetEditorModel } from "./def"
import { widgetFixtureProps } from "./fixtures"
import { ReadWidgetEditorClock, WidgetEditorMessage } from "./messages"
import { MeasurePreview } from "./view-preview"
import { WidgetEditorPageNoDeps } from "./WidgetEditorPage"

/** A board holding one widget `w` built from `dataSource`. */
export const boardWith = (
	visualization: string,
	dataSource: unknown,
	display: Readonly<Record<string, unknown>>,
): DashboardDocument =>
	Schema.decodeUnknownSync(DashboardDocument)({
		id: "dash_platform",
		name: "Board",
		timeRange: { type: "relative", value: "6h" },
		widgets: [{ id: "w", visualization, dataSource, display, layout: { x: 0, y: 0, w: 3, h: 4 } }],
		createdAt: "2026-09-19T12:00:00.000Z",
		updatedAt: "2026-09-28T12:00:00.000Z",
		schemaVersion: 3,
	})

/** The stored widget `widgetId` of `board`. */
export const storedOf = (board: DashboardDocument, widgetId: string): Widget =>
	Option.getOrThrow(Arr.findFirst(board.widgets, (widget) => widget.id === widgetId))

type Opened = Readonly<{
	board?: DashboardDocument
	widgetId?: string
	grants?: ReadonlyArray<Policy.Permission>
	/** The where editors' provider lookups, once answered. */
	autocomplete?: AutocompleteSlots
	/** The funnel and paths panels' suggestions, once answered. */
	suggestions?: Readonly<Record<string, ReadonlyArray<Suggestion>>>
}>

/** The editor's update over its real Commands, on `widgetId` of `board`, seeded. */
export const openedStory = ({
	board = EDITOR_BOARD,
	widgetId = "throughput",
	grants = EDITOR,
}: Opened = {}) =>
	Effect.gen(function* () {
		const s = yield* Story.make(WidgetEditorPageNoDeps, widgetFixtureProps("org_story", { widgetId }))
		s.expectExact(ReadWidgetEditorClock).resolve(
			ReadWidgetEditorClock,
			WidgetEditorMessage.ReadClock({ nowMs: WIDGET_NOW }),
		)
		s.loaded("grants", grants)
		s.keepPending("themeColors").keepPending("chartRuntime")
		s.loaded("board", board)
		return s
	})

/** The editor drawn as `model` (from a Story's edits), on `widgetId` of `board`. */
export const drawnScene = (
	model: WidgetEditorModel,
	{
		board = EDITOR_BOARD,
		widgetId = "throughput",
		grants = EDITOR,
		autocomplete,
		suggestions,
	}: Opened = {},
) =>
	Effect.gen(function* () {
		const s = yield* HtmlScene.make(WidgetEditorPageNoDeps, widgetFixtureProps("org_story", { widgetId }))
		s.given(model, {
			board,
			grants,
			...Option.match(Option.fromUndefinedOr(autocomplete), {
				onNone: () => undefined,
				onSome: (autocomplete) => ({ autocomplete }),
			}),
			...Option.match(Option.fromUndefinedOr(suggestions), {
				onNone: () => undefined,
				onSome: (suggestions) => ({ suggestions }),
			}),
		})
		s.keepPending("themeColors").keepPending("chartRuntime")
		if (model.state !== null) s.expectMount(MeasurePreview())
		return s
	})
