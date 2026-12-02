// Baselines: the Foldkit /settings Ingestion tab's HTML (in the page) per state, in Clerk mode.
import { beforeAll, describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"
import type * as IngestionModel from "../../../../page/settings/ingestion/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const Dialog = await import("@maple/views/ui/dialog")
const { Message: IngMessage } = await import("../../../../page/settings/ingestion/message")
const { Message: RulesMessage } = await import("../../../../page/settings/ingestion/ingest-rules")
const MappingDialog = await import("../../../../page/settings/ingestion/mapping-dialog")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, MEMBER, pageHtml, settled, steps } = await import("../page/baseline-support")
const fx = await import("./fixture-ingestion")
const { Effect, Result } = await import("effect")
const { awaitHighlighter } = await import("@maple/views/lib/highlight")

// The setup snippets colour once the highlighter loads; wait for it so every state is coloured.
beforeAll(() => Effect.runPromise(awaitHighlighter))
const { toLoadFailure } = await import("@maple/views/data/load-failure")

const ing = (message: typeof IngMessage.Type) => Message.GotIngestionMessage({ message })
const rules = (message: typeof RulesMessage.Type) => ing(IngMessage.GotIngestRulesMessage({ message }))
const fail = () => Result.fail(toLoadFailure(new Error("The API is down")))

const patched = (model: Model, patch: (tab: IngestionModel.Model) => Partial<IngestionModel.Model>): Model =>
	model.tab?._tag === "Ingestion"
		? { ...model, tab: { _tag: "Ingestion", model: { ...model.tab.model, ...patch(model.tab.model) } } }
		: model

const READS = [
	ing(IngMessage.CompletedFetchOverview({ result: Result.succeed(fx.overviewRows()) })),
	ing(IngMessage.CompletedFetchIngestKeys({ result: Result.succeed(fx.ingestKeys()) })),
	ing(IngMessage.CompletedFetchRecommendations({ result: Result.succeed([fx.renameRecommendation()]) })),
	ing(IngMessage.CompletedFetchMappings({ result: Result.succeed([fx.attributeMapping()]) })),
	rules(RulesMessage.CompletedFetch({ result: Result.succeed(fx.ingestRules()) })),
	rules(RulesMessage.CompletedFetchStats({ result: Result.succeed(fx.ingestRuleStats()) })),
	rules(RulesMessage.CompletedFetchSuggestions({ result: Result.succeed(fx.ingestRuleSuggestions()) })),
]

const at = (grants = ADMIN) => settled({ tab: "ingestion" }, { grants })
const loadedAs = (grants = ADMIN) => steps(at(grants), READS)
const loaded = loadedAs()

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at()],
	[
		"failed",
		steps(at(), [
			ing(IngMessage.CompletedFetchOverview({ result: fail() })),
			ing(IngMessage.CompletedFetchIngestKeys({ result: fail() })),
			ing(IngMessage.CompletedFetchRecommendations({ result: fail() })),
			ing(IngMessage.CompletedFetchMappings({ result: fail() })),
			rules(RulesMessage.CompletedFetch({ result: fail() })),
			rules(RulesMessage.CompletedFetchStats({ result: fail() })),
			rules(RulesMessage.CompletedFetchSuggestions({ result: fail() })),
		]),
	],
	["loaded", loaded],
	["member", loadedAs(MEMBER)],
	[
		"no-telemetry",
		steps(at(), [
			...READS.slice(1),
			ing(IngMessage.CompletedFetchOverview({ result: Result.succeed([]) })),
		]),
	],
	["key-revealed", steps(loaded, [ing(IngMessage.ToggledKeyReveal({ kind: "private" }))])],
	["roll-open", steps(loaded, [ing(IngMessage.ClickedRegenerateKey({ kind: "public" }))])],
	["setup-open", steps(loaded, [ing(IngMessage.ClickedShowSetup())])],
	[
		"setup-python",
		steps(loaded, [
			ing(IngMessage.ClickedShowSetup()),
			ing(IngMessage.ClickedFramework({ framework: "python" })),
		]),
	],
	["recommendations-closed", steps(loaded, [ing(IngMessage.ClickedRecommendationTab({ tab: "closed" }))])],
	[
		"applying",
		steps(loaded, [ing(IngMessage.ClickedApplyRecommendation({ id: fx.renameRecommendation().id }))]),
	],
	[
		"mapping-new",
		patched(loaded, (tab) => ({ mappingDialog: MappingDialog.open(tab.mappingDialog, null).model })),
	],
	[
		"mapping-edit",
		patched(loaded, (tab) => ({
			mappingDialog: MappingDialog.open(tab.mappingDialog, fx.attributeMapping()).model,
		})),
	],
	[
		"mapping-delete",
		patched(loaded, (tab) => ({
			deleting: fx.attributeMapping(),
			deleteDialog: Dialog.open(tab.deleteDialog).model,
		})),
	],
	[
		"rule-delete",
		patched(loaded, (tab) => ({
			ingestRules: {
				...tab.ingestRules,
				deleting: fx.ingestRules()[0] ?? null,
				deleteDialog: Dialog.open(tab.ingestRules.deleteDialog).model,
			},
		})),
	],
	[
		"no-rules",
		steps(at(), [
			...READS.slice(0, 4),
			rules(RulesMessage.CompletedFetch({ result: Result.succeed([]) })),
			rules(RulesMessage.CompletedFetchStats({ result: Result.succeed(fx.ingestRuleStats()) })),
			rules(
				RulesMessage.CompletedFetchSuggestions({
					result: Result.succeed(fx.ingestRuleSuggestions(0)),
				}),
			),
		]),
	],
]

// The rule sparks' SVG `<title>` is dropped: Effect UI's SVG vocabulary has none, so the spark
// keeps only its `aria-label` (the open item in docs/effect-ui-migration.md). Same bars.
const withoutSvgTitles = (html: string) => html.replace(/<title>[^<]*<\/title>/g, "")

describe("Foldkit /settings Ingestion baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(withoutSvgTitles(await pageHtml(model))).toMatchFileSnapshot(
			`__parity__/tab-${name}.html`,
		)
	})
})
