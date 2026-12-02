// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The preview hero: the editor's range picker over the widget as it would render. */
import { Mount } from "@effect/ui"
import { presetLabel } from "@maple/ui/lib/time-preset"
import { HStack } from "@maple/views/kit/Stack"
import { Array as Arr, Effect, Queue, Stream } from "effect"
import { PRESET_VALUES } from "../../../../page/kit/time-controls"
import { TimeRangePicker, TimeRangePickerEvents } from "../../../kit/TimeRangePicker"
import type { EditorH, EditorView } from "./editor"
import { WidgetEditorMessage as Msg } from "./messages"
import { WidgetPreview } from "./PreviewTile"

/** The preview pane's width in 100 px steps, now and on resize. */
export const MeasurePreview = Mount.makeStream("widgetEditor/MeasurePreview", {}, (element: HTMLElement) =>
	Stream.callback<Msg>((queue) =>
		Effect.acquireRelease(
			Effect.sync(() => {
				const measure = (width: number) => {
					if (Number.isFinite(width) && width > 0)
						Queue.offerUnsafe(
							queue,
							Msg.MeasuredPreview({ widthPx: Math.max(100, Math.floor(width / 100) * 100) }),
						)
				}
				measure(element.getBoundingClientRect().width)
				const observer = new ResizeObserver((entries) =>
					Arr.forEach(entries, (entry) => measure(entry.contentRect.width)),
				)
				observer.observe(element)
				return observer
			}),
			(observer) => Effect.sync(() => observer.disconnect()),
		).pipe(Effect.flatMap(() => Effect.never)),
	),
)

const timeLabel = (v: EditorView): string => {
	const range = v.model.timeRange
	return range === null
		? ""
		: range.type === "relative"
			? presetLabel(range.value)
			: `${range.startTime} - ${range.endTime}`
}

export const previewHero = (h: EditorH, v: EditorView) => {
	const range = v.model.timeRange
	const widget = v.preview
	return h.div.class("border-b bg-surface-sunken p-6").children(
		HStack(h, { align: "stretch", justify: "end", className: "mb-3" }).children(
			TimeRangePicker(h, {
				key: "widget-editor-time-range",
				props: {
					id: "widget-editor-time-range",
					label: timeLabel(v),
					...(range?.type === "relative" ? { selectedPreset: range.value } : undefined),
					presets: PRESET_VALUES,
					timeZone: v.timeZone,
					hasHotkey: false,
				},
				onEmit: (event) =>
					TimeRangePickerEvents.match(event, {
						PickedRange: ({ patch }) => Msg.PickedPreviewRange({ patch }),
						RejectedRange: () => undefined,
					}),
			}),
		),
		h.div
			.class("h-[420px]")
			.onMount(MeasurePreview())
			.children(
				widget !== null &&
					WidgetPreview(h, {
						key: "widget-editor-preview",
						onEmit: ({ message }) => Msg.ChangedPreviewFailure({ message }),
						props: {
							widget,
							gate: v.gate,
							sparkGate: v.sparkGate,
							nowMs: v.model.nowMs,
							timeZone: v.timeZone,
							themeColors: v.themeColors,
							chartRuntime: v.chartRuntime,
						},
					}),
			),
	)
}
