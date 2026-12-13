// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The session page's steps for captured bodies and the span popover: copies, disclosures, clamps, the panel. */
import { Number as Num, Array as Arr, Record as Rec, String as Str } from "effect"
import { disclosed } from "./Bodies"
import {
	CopyPanelValue,
	CopySessionPayload,
	RunSessionCodeAction,
	WaitCodeCopied,
	WaitPanelCopyHold,
	WaitPayloadCopyHold,
} from "./commands"
import { freshSpanPanel, type SessionModel, type SpanPanelState } from "./messages"
import type { Current } from "./SessionPage"
import { POPOVER_KEY } from "./SpanPopoverMessages"

const toggledIn = (values: ReadonlyArray<string>, value: string): ReadonlyArray<string> =>
	values.includes(value) ? Arr.filter(values, (candidate) => candidate !== value) : [...values, value]

const notPopover = (key: string) => !Str.startsWith(`${POPOVER_KEY}:`)(key)

/** A new span starts from the defaults: no disclosures, nothing measured, a fresh panel. */
export const forSpan = (model: SessionModel, spanId: string | undefined): Partial<SessionModel> =>
	model.spanPanel.spanId === (spanId ?? null)
		? {}
		: {
				spanPanel: freshSpanPanel(spanId ?? null),
				openRows: Arr.filter(model.openRows, notPopover),
				clampedBodies: Arr.filter(model.clampedBodies, notPopover),
			}

/** The open span's panel state, a fresh one when the model's belongs to another span. */
export const panelOf = (model: SessionModel, spanId: string | undefined): SpanPanelState =>
	model.spanPanel.spanId === (spanId ?? null) ? model.spanPanel : freshSpanPanel(spanId ?? null)

const evolvePanel = ($: Current, f: (panel: SpanPanelState) => SpanPanelState) =>
	f(panelOf($.model, $.props.search.span))

export const bodyUpdate = {
	Ignored: ($: Current) => $.model,
	MeasuredClamp: ($: Current, { key, isClamped }: { key: string; isClamped: boolean }) =>
		$.model.clampedBodies.includes(key) === isClamped
			? $.model
			: $.evolve({ clampedBodies: toggledIn($.model.clampedBodies, key) }),
	PressedBodyView: ($: Current, { key, isRaw }: { key: string; isRaw: boolean }) =>
		disclosed($.model.openRows, key, false) === isRaw
			? $.model
			: $.evolve({ openRows: toggledIn($.model.openRows, key) }),
	ClickedPayloadCopy: ($: Current, { key, text }: { key: string; text: string }) => {
		const generation = Num.increment($.model.payloadCopy.generation)
		const status = $.model.payloadCopy.key === key ? $.model.payloadCopy.status : "idle"
		return $.evolve({ payloadCopy: { key, status, generation } }).run(
			CopySessionPayload.make({ key, text, generation }),
		)
	},
	CompletedPayloadCopy: (
		$: Current,
		{ key, generation, isCopied }: { key: string; generation: number; isCopied: boolean },
	) =>
		$.model.payloadCopy.key === key && $.model.payloadCopy.generation === generation
			? $.evolve({ payloadCopy: { key, generation, status: isCopied ? "copied" : "error" } }).run(
					WaitPayloadCopyHold.make({ key, generation }),
				)
			: $.model,
	ElapsedPayloadCopy: ($: Current, { key, generation }: { key: string; generation: number }) =>
		$.model.payloadCopy.key === key && $.model.payloadCopy.generation === generation
			? $.evolve({ payloadCopy: { key, generation, status: "idle" } })
			: $.model,
	// Nothing is written while the check is showing.
	ClickedCodeAction: (
		$: Current,
		{ action, code, language }: { action: "copy" | "download"; code: string; language: string },
	) =>
		action === "copy" && $.model.codeCopy.code === code
			? $.model
			: $.run(RunSessionCodeAction.make({ action, code, language })),
	CompletedCodeAction: ($: Current, { code, isCopied }: { code: string; isCopied: boolean }) => {
		if (!isCopied) return $.model
		const generation = Num.increment($.model.codeCopy.generation)
		return $.evolve({ codeCopy: { code, generation } }).run(WaitCodeCopied.make({ generation }))
	},
	ElapsedCodeCopied: ($: Current, { generation }: { generation: number }) =>
		generation === $.model.codeCopy.generation
			? $.evolve({ codeCopy: { code: null, generation } })
			: $.model,
	ClickedRetrySpanDetail: ($: Current) =>
		$.evolve({
			spanPanel: evolvePanel($, (panel) => ({
				...panel,
				detailAttempt: Num.increment(panel.detailAttempt),
			})),
		}),
	ClickedPanelCopy: ($: Current, { id, text }: { id: string; text: string }) => {
		const panel = panelOf($.model, $.props.search.span)
		const generation = Num.increment(panel.copies[id]?.generation ?? 0)
		const status = panel.copies[id]?.status ?? "idle"
		if (text === "")
			return $.evolve({
				spanPanel: { ...panel, copies: Rec.set(panel.copies, id, { status: "error", generation }) },
			}).run(WaitPanelCopyHold.make({ id, generation }))
		return $.evolve({
			spanPanel: { ...panel, copies: Rec.set(panel.copies, id, { status, generation }) },
		}).run(CopyPanelValue.make({ id, text, generation }))
	},
	CompletedPanelCopy: (
		$: Current,
		{ id, generation, isCopied }: { id: string; generation: number; isCopied: boolean },
	) => {
		const panel = $.model.spanPanel
		return panel.copies[id]?.generation === generation
			? $.evolve({
					spanPanel: {
						...panel,
						copies: Rec.set(panel.copies, id, {
							status: isCopied ? "copied" : "error",
							generation,
						}),
					},
				}).run(WaitPanelCopyHold.make({ id, generation }))
			: $.model
	},
	ElapsedPanelCopy: ($: Current, { id, generation }: { id: string; generation: number }) => {
		const panel = $.model.spanPanel
		return panel.copies[id]?.generation === generation
			? $.evolve({
					spanPanel: {
						...panel,
						copies: Rec.set(panel.copies, id, { status: "idle", generation }),
					},
				})
			: $.model
	},
	ToggledPanelCollapsible: ($: Current, { id }: { id: string }) =>
		$.evolve({
			spanPanel: evolvePanel($, (panel) => ({ ...panel, openIds: toggledIn(panel.openIds, id) })),
		}),
	ToggledPanelError: ($: Current) =>
		$.evolve({
			spanPanel: evolvePanel($, (panel) => ({ ...panel, isErrorExpanded: !panel.isErrorExpanded })),
		}),
	PickedSpanTab: ($: Current, { tab }: { tab: SessionModel["spanTab"] }) =>
		tab === null ? $.model : $.evolve({ spanTab: tab }),
}
