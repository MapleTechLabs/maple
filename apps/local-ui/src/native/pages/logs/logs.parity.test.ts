// Baselines: the Foldkit Local logs page's HTML per state, written while it still renders.
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as LogsExplorer from "@maple/views/logs/explorer"
import {
	FIXTURE_ATTRIBUTE_KEYS,
	FIXTURE_FACETS,
	FIXTURE_NOW_MS,
	FIXTURE_PATTERNS,
	FIXTURE_VOLUME,
	fixtureLogs,
} from "@maple/views/logs/fixtures"
import { foldkitHtml } from "@maple/views/parity/render"
import * as LogsStream from "@maple/views/ui/logs/logs-stream"
import { Effect, Array as Arr, Result } from "effect"
import type { HtmlBuilder } from "foldkit/html"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import * as Dialog from "@maple/views/ui/dialog"
import { beforeAll, describe, expect, it } from "vitest"
import type { PageContext } from "../../../page/contract"
import type { PageViewInputs } from "../../../page/kit/inputs"
import { Message } from "../../../page/logs/message"
import type { Model } from "../../../page/logs/model"
import { init, update } from "../../../page/logs/update"
import { view } from "../../../page/logs/view"

const contextAt = (search = ""): PageContext => ({
	env: { apiBase: "", port: "4318", otlpEndpoint: "http://127.0.0.1:4318", isHosted: false },
	location: { path: "/logs", search },
	rememberedRange: "12h",
	timeFormat: { locale: "en-US", timeZone: "UTC" },
	canGoBack: false,
})

const inputsOf = (context: PageContext): PageViewInputs => ({
	context,
	presenceOf: () => ({ status: "present", lastSeenMs: FIXTURE_NOW_MS - 3_600_000 }),
	presenceNowMs: FIXTURE_NOW_MS,
	clockMs: 0,
	hasNewDataSince: () => false,
})

const html = (model: Model, context: PageContext) =>
	foldkitHtml((h: HtmlBuilder<unknown>) =>
		h.submodel({ slotId: "page", model, view, viewInputs: inputsOf(context), toParentMessage: (m) => m }),
	)

const ex = (message: LogsExplorer.Message) => Message.GotExplorerMessage({ message })
const FAILURE = toLoadFailure(new Error("chDB is not running"))

/** Entered at `search` with the clock read and the source answered: every read in flight. */
const entered = (context: PageContext, hasPatterns = true): Model =>
	Arr.reduce(
		[
			Message.CompletedReadClock({ nowMs: FIXTURE_NOW_MS }),
			ex(LogsExplorer.Message.CompletedReadSource({ hasPatterns })),
			ex(LogsExplorer.Message.MountedFilterRail()),
		],
		init(context).model,
		(model, message) => update(model, message, context).model,
	)

const answered = (
	model: Model,
	context: PageContext,
	answers: Readonly<{ isFailed?: boolean; isEmpty?: boolean }> = {},
): Model => {
	const { explorer } = model
	const fail = <A>(value: A) => (answers.isFailed === true ? Result.fail(FAILURE) : Result.succeed(value))
	const messages: ReadonlyArray<LogsExplorer.Message> = [
		...(explorer.firstPage.key === null
			? []
			: [
					LogsExplorer.Message.CompletedFetchFirstPage({
						key: explorer.firstPage.key,
						result: fail({ logs: answers.isEmpty === true ? [] : fixtureLogs(8), cursor: null }),
					}),
				]),
		...(explorer.patterns.key === null
			? []
			: [
					LogsExplorer.Message.CompletedFetchPatterns({
						key: explorer.patterns.key,
						result: fail(FIXTURE_PATTERNS),
					}),
				]),
		LogsExplorer.Message.CompletedFetchFacets({
			key: explorer.facets.key ?? "",
			result: fail(FIXTURE_FACETS),
		}),
		LogsExplorer.Message.CompletedFetchVolume({
			key: explorer.volume.key ?? "",
			result: fail(answers.isEmpty === true ? [] : FIXTURE_VOLUME),
		}),
		LogsExplorer.Message.CompletedFetchAttributeKeys({
			key: explorer.attributeKeys.key ?? "",
			result: Result.succeed(FIXTURE_ATTRIBUTE_KEYS),
		}),
	]
	return Arr.reduce(Arr.map(messages, ex), model, (next, message) => update(next, message, context).model)
}

const settled = (model: Model): Model => ({
	...model,
	explorer: {
		...model.explorer,
		detail: {
			...model.explorer.detail,
			dialog: Dialog.init(model.explorer.detail.dialog.id, "sheet", { isOpen: true }),
		},
	},
})

// Highlighted JSON is drawn once the highlighter loaded; the sheet is drawn settled open.
beforeAll(() => Effect.runPromise(awaitHighlighter))

describe("local logs baselines", () => {
	it("draws every state", async () => {
		const plain = contextAt()
		const patterns = contextAt("mode=patterns")
		const filtered = contextAt("severities=ERROR&services=checkout&search=declined")
		const loaded = answered(entered(plain), plain)
		const states: ReadonlyArray<readonly [string, Model, PageContext]> = [
			["loading", entered(plain), plain],
			["loaded", loaded, plain],
			["loaded-no-patterns", answered(entered(plain, false), plain), plain],
			["filtered", answered(entered(filtered), filtered), filtered],
			["patterns", answered(entered(patterns), patterns), patterns],
			["empty", answered(entered(plain), plain, { isEmpty: true }), plain],
			["failed", answered(entered(plain), plain, { isFailed: true }), plain],
			[
				"sheet",
				settled(
					update(
						loaded,
						ex(
							LogsExplorer.Message.GotStreamMessage({
								message: LogsStream.Message.ClickedRow({ index: 2 }),
							}),
						),
						plain,
					).model,
				),
				plain,
			],
		]
		await Promise.all(
			Arr.map(states, async ([name, model, context]) =>
				expect(await html(model, context)).toMatchFileSnapshot(`__parity__/${name}.html`),
			),
		)
	})
})
