// Baselines: the Foldkit /settings Data sources tab's HTML (in the page) per state, in Clerk mode.
import { describe, expect, it, vi } from "vitest"
import type { Model } from "../../../../page/settings/model"
import type * as DsModel from "../../../../page/settings/data-sources/model"

// The Foldkit page reads the auth mode once, when its module loads: set Clerk mode, then load it.
vi.stubEnv("VITE_MAPLE_AUTH_MODE", "clerk")
const Dialog = await import("@maple/views/ui/dialog")
const { Message: DsMessage } = await import("../../../../page/settings/data-sources/model")
const { Message } = await import("../../../../page/settings/message")
const { ADMIN, MEMBER, pageHtml, settled, steps } = await import("../page/baseline-support")
const fx = await import("./fixture-data-sources")
const { Result } = await import("effect")
const { toLoadFailure } = await import("@maple/views/data/load-failure")

type Search = Parameters<typeof settled>[0]
const ds = (message: typeof DsMessage.Type) => Message.GotDataSourcesMessage({ message })
const fail = () => Result.fail(toLoadFailure(new Error("The API is down")))

const patched = (model: Model, patch: (tab: DsModel.Model) => Partial<DsModel.Model>): Model =>
	model.tab?._tag === "DataSources"
		? { ...model, tab: { _tag: "DataSources", model: { ...model.tab.model, ...patch(model.tab.model) } } }
		: model

const SOURCES = ds(
	DsMessage.CompletedFetchSources({ result: Result.succeed([fx.shopSource(), fx.clerkSource()]) }),
)
const CATALOG = ds(
	DsMessage.CompletedFetchCatalog({ id: fx.SHOP_ID, result: Result.succeed(fx.shopCatalog()) }),
)

const at = (search: Search = {}, grants = ADMIN) => settled({ tab: "data-sources", ...search }, { grants })
const loaded = steps(at(), [SOURCES])
const detail = steps(loaded, [ds(DsMessage.ClickedOpen({ id: fx.SHOP_ID })), CATALOG])

const STATES: ReadonlyArray<readonly [string, Model]> = [
	["loading", at()],
	["failed", steps(at(), [ds(DsMessage.CompletedFetchSources({ result: fail() }))])],
	["empty", steps(at(), [ds(DsMessage.CompletedFetchSources({ result: Result.succeed([]) }))])],
	["list", loaded],
	["list-member", steps(at({}, MEMBER), [SOURCES])],
	["pick-kind", steps(loaded, [ds(DsMessage.ClickedConnect())])],
	[
		"form-clickhouse",
		steps(loaded, [ds(DsMessage.ClickedConnect()), ds(DsMessage.ClickedKind({ kind: "clickhouse" }))]),
	],
	[
		"form-invalid",
		steps(loaded, [
			ds(DsMessage.ClickedConnect()),
			ds(DsMessage.ClickedKind({ kind: "clickhouse" })),
			ds(DsMessage.ChangedField({ field: "name", value: "warehouse" })),
			ds(DsMessage.ClickedSubmit()),
		]),
	],
	["form-clerk-link", steps(at({ connect: "clerk" }), [SOURCES])],
	["form-edit", steps(loaded, [ds(DsMessage.ClickedEdit({ id: fx.SHOP_ID }))])],
	["detail", detail],
	["detail-catalog-loading", steps(loaded, [ds(DsMessage.ClickedOpen({ id: fx.SHOP_ID }))])],
	[
		"detail-catalog-failed",
		steps(loaded, [
			ds(DsMessage.ClickedOpen({ id: fx.SHOP_ID })),
			ds(DsMessage.CompletedFetchCatalog({ id: fx.SHOP_ID, result: fail() })),
		]),
	],
	["detail-editing-entry", steps(detail, [ds(DsMessage.ClickedEditEntry({ name: "shop.payments" }))])],
	["detail-testing", steps(detail, [ds(DsMessage.ClickedTest({ id: fx.SHOP_ID }))])],
	["detail-refreshing", steps(detail, [ds(DsMessage.ClickedRefreshCatalog())])],
	["detail-delete-open", patched(detail, (tab) => ({ deleteDialog: Dialog.open(tab.deleteDialog).model }))],
	[
		"detail-member",
		steps(at({}, MEMBER), [SOURCES, ds(DsMessage.ClickedOpen({ id: fx.SHOP_ID })), CATALOG]),
	],
	["detail-link", steps(at({ source: fx.SHOP_ID }), [SOURCES, CATALOG])],
]

describe("Foldkit /settings Data sources baselines", () => {
	it.each(STATES)("%s", async (name, model) => {
		await expect(await pageHtml(model)).toMatchFileSnapshot(`__parity__/tab-${name}.html`)
	})
})
