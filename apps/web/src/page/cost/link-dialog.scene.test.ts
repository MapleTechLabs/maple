import { OrgId } from "@maple/domain"
import {
	CostBreakdownResponse,
	CostServiceLinkListResponse,
	CostSourcesResponse,
	CostTimeseriesResponse,
	CostTotalsResponse,
} from "@maple/domain/http"
import { CostServiceLinkId } from "@maple/primitives"
import * as Combobox from "@maple/views/ui/combobox"
import { ResolveThemeColors, ThemeMessage } from "@maple/views/charts/theme-colors"
import { toLoadFailure } from "@maple/views/data/load-failure"
import * as Dialog from "@maple/views/ui/dialog"
import { Array as Arr, Option, Result, Schema, String as Str } from "effect"
import { AsyncData } from "foldkit"
import { expect as expectView, given, Mount, role, scene, text, withViewInputs } from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { PageOutMessage, type PageContext } from "../contract"
import * as LinkDialog from "./link-dialog"
import { Message } from "./message"
import type { Model, Search } from "./model"
import { init, update } from "./update"
import { view as pageView } from "./view"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_acme"),
	pinnedNamespace: null,
	timeZone: "UTC",
}
const window = { startTime: "2026-10-12 00:00:00", endTime: "2026-11-10 14:30:00" }
const NOW = Date.UTC(2026, 10, 10, 14, 30)

const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()
const resolveTheme = Mount.resolve(ResolveThemeColors, ThemeMessage.ResolvedThemeColors({ colors: {} }))
const dialogMounted = Mount.resolve(Dialog.MountDialog, Dialog.Message.CompletedMountDialog())
const comboboxMounted = Mount.resolve(Combobox.MountCombobox, Combobox.Message.CompletedMountCombobox())
const fold = (model: Model, messages: ReadonlyArray<Message>) =>
	Arr.reduce(messages, model, (next, message) => pageUpdate(next, message).model)

const LINKS = Schema.decodeSync(CostServiceLinkListResponse)({
	links: [
		{
			id: "0190f2b3-0000-4000-8000-000000000001",
			match: "resource",
			value: "example-web",
			serviceName: "storefront",
			updatedAt: NOW,
		},
	],
})

const SOURCES = Schema.decodeSync(CostSourcesResponse)({
	sources: [
		{
			id: "0190f2b3-0000-7000-8000-00000000c063",
			provider: "vercel",
			connectionRef: "0190f2b3-0000-7000-8000-00000000a063",
			accountId: "team_1",
			status: "ok",
			watermarkDate: "2026-11-09",
			backfillDate: "2025-10-01",
			historyComplete: true,
			lastSyncedAt: NOW - 3_600_000,
			lastError: null,
			lastErrorReason: null,
			requestsThisMonth: 0,
		},
	],
})

/** The page at `search` with every read answered: three resources, one of them linked. */
const RESOURCE_ROWS = [
	{ key: "example-web", cost: 30, previousCost: 25 },
	{ key: "example-docs", cost: 20, previousCost: 15 },
	{ key: "", cost: 10, previousCost: 10 },
]

const populated = (search: Search, links = LINKS, rows = RESOURCE_ROWS): Model => {
	const resolved = pageUpdate(
		init({ search }, context).model,
		Message.CompletedResolveWindow({ window, nowMs: NOW, mode: "Load" }),
	).model
	const withSources = pageUpdate(
		resolved,
		Message.CompletedLoadSources({ key: resolved.sources.key ?? "", result: Result.succeed(SOURCES) }),
	).model
	return fold(withSources, [
		Message.CompletedLoadServiceLinks({ result: Result.succeed(links) }),
		Message.CompletedLoadTotals({
			key: withSources.totals.key ?? "",
			result: Result.succeed(
				Schema.decodeSync(CostTotalsResponse)({
					cost: 60,
					previousCost: 50,
					estimatedDays: 0,
					currency: "USD",
					currencies: ["USD"],
					days: 30,
				}),
			),
		}),
		Message.CompletedLoadTimeseries({
			key: withSources.timeseries.key ?? "",
			result: Result.succeed(
				Schema.decodeSync(CostTimeseriesResponse)({
					days: ["2026-11-09"],
					series: [],
					estimatedFrom: null,
					currency: "USD",
				}),
			),
		}),
		Message.CompletedLoadBreakdown({
			key: withSources.breakdown.key ?? "",
			result: Result.succeed(
				Schema.decodeSync(CostBreakdownResponse)({
					currency: "USD",
					rows,
				}),
			),
		}),
	])
}

const typed = (value: string) =>
	Message.GotLinkDialogMessage({
		message: LinkDialog.Message.GotServiceMessage({ message: Combobox.Message.ChangedInput({ value }) }),
	})

const DOCS_TARGET = { match: "resource", value: "example-docs", label: "example-docs", link: null } as const

describe("linking cost to a service", () => {
	test("grouped by resource, an unlinked row offers a link, a linked one names its service, a nameless one neither", () => {
		scene(
			{ update: pageUpdate, view },
			given(populated({ groupBy: "resource" })),
			resolveTheme,
			expectView(role("columnheader", { name: "Service" })).toExist(),
			expectView(role("button", { name: "Change the service of example-web: storefront" })).toExist(),
			// example-docs is the only row with a link to make: "No resource" has no key to match.
			expectView(role("button", { name: "Link example-docs to a service" })).toExist(),
			expectView(role("button", { name: "Link No resource to a service" })).not.toExist(),
		)
	})

	test("saving sends the link for the row, then reads the links and the cost again", () => {
		const opened = pageUpdate(
			populated({ groupBy: "resource" }),
			Message.ClickedLinkRow({ target: DOCS_TARGET }),
		)
		expect(Arr.map(opened.commands ?? [], ({ name }) => name)).toContain("FetchCostLinkServiceNames")
		const filled = fold(opened.model, [typed("docs-site")])
		const saving = pageUpdate(
			filled,
			Message.GotLinkDialogMessage({ message: LinkDialog.Message.ClickedSave() }),
		)
		const put = Arr.findFirst(saving.commands ?? [], ({ name }) => name === "PutCostServiceLink")
		expect(Option.map(put, ({ args }) => args)).toEqual(
			Option.some({ match: "resource", value: "example-docs", serviceName: "docs-site" }),
		)

		const saved = pageUpdate(
			saving.model,
			Message.GotLinkDialogMessage({
				message: LinkDialog.Message.CompletedSave({
					result: Result.succeed({
						id: Schema.decodeSync(CostServiceLinkId)("0190f2b3-0000-4000-8000-000000000002"),
						match: "resource",
						value: "example-docs",
						serviceName: "docs-site",
						updatedAt: NOW,
					}),
				}),
			}),
		)
		expect(saved.outMessage).toEqual(
			PageOutMessage.RequestedToast({
				type: "success",
				title: "example-docs linked to docs-site",
				description: "",
			}),
		)
		expect(Arr.map(saved.commands ?? [], ({ name }) => name)).toEqual(
			expect.arrayContaining(["FetchCostServiceLinks", "FetchCostBreakdown"]),
		)
	})

	test("a refused save stays open and says why", () => {
		const opened = fold(populated({ groupBy: "resource" }), [
			Message.ClickedLinkRow({ target: DOCS_TARGET }),
			typed("x"),
		])
		const refused = fold(opened, [
			Message.GotLinkDialogMessage({ message: LinkDialog.Message.ClickedSave() }),
			Message.GotLinkDialogMessage({
				message: LinkDialog.Message.CompletedSave({
					result: Result.fail({
						...toLoadFailure("refused"),
						message: "An organization can hold at most 500 service links.",
					}),
				}),
			}),
		])
		scene(
			{ update: pageUpdate, view },
			given(refused),
			resolveTheme,
			dialogMounted,
			comboboxMounted,
			expectView(text("An organization can hold at most 500 service links.")).toExist(),
		)
		expect(refused.linkDialog.write).toBe("Idle")
	})

	test("the service already linked cannot be saved again, and the link can be removed", () => {
		const target = {
			...DOCS_TARGET,
			value: "example-web",
			label: "example-web",
			link: LINKS.links[0] ?? null,
		}
		const opened = fold(populated({ groupBy: "resource" }), [Message.ClickedLinkRow({ target })])
		expect(LinkDialog.canSave(opened.linkDialog)).toBe(false)
		const removing = pageUpdate(
			opened,
			Message.GotLinkDialogMessage({ message: LinkDialog.Message.ClickedRemove() }),
		)
		expect(Arr.map(removing.commands ?? [], ({ name }) => name)).toContain("RemoveCostServiceLink")
	})

	test("a viewer who cannot manage sources sees the service, and no link to make", () => {
		const viewer = fold(populated({ groupBy: "resource" }), [
			Message.CompletedReadGrants({ grants: ["telemetry:read"] }),
		])
		scene(
			{ update: pageUpdate, view },
			given(viewer),
			resolveTheme,
			expectView(text("storefront")).toExist(),
			expectView(
				role("button", { name: "Change the service of example-web: storefront" }),
			).not.toExist(),
			expectView(role("button", { name: "Link example-docs to a service" })).not.toExist(),
		)
	})

	test("grouped by service, the rows are the services and carry no link column", () => {
		const byService = populated({ groupBy: "service" }, LINKS, [
			{ key: "storefront", cost: 30, previousCost: 25 },
			{ key: "", cost: 30, previousCost: 25 },
		])
		scene(
			{ update: pageUpdate, view },
			given(byService),
			resolveTheme,
			expectView(text("Cost by service")).toExist(),
			expectView(role("link", { name: "storefront" })).toExist(),
			expectView(role("button", { name: "Link storefront to a service" })).not.toExist(),
			expectView(
				role("button", { name: "Change the service of storefront: storefront" }),
			).not.toExist(),
		)
	})

	test("a name longer than a link takes cannot be saved, and the field says why", () => {
		const opened = fold(populated({ groupBy: "resource" }), [
			Message.ClickedLinkRow({ target: DOCS_TARGET }),
			typed(Str.repeat(121)("s")),
		])
		expect(LinkDialog.canSave(opened.linkDialog)).toBe(false)
		scene(
			{ update: pageUpdate, view },
			given(opened),
			resolveTheme,
			dialogMounted,
			comboboxMounted,
			expectView(text("A service name is at most 120 bytes long.")).toExist(),
		)
		expect(LinkDialog.canSave(fold(opened, [typed(Str.repeat(120)("s"))]).linkDialog)).toBe(true)
	})

	test("a link whose row is gone from the table stays listed, to change or remove", () => {
		const gone = Schema.decodeSync(CostServiceLinkListResponse)({
			links: [
				...Schema.encodeSync(CostServiceLinkListResponse)(LINKS).links,
				{
					id: "0190f2b3-0000-4000-8000-000000000003",
					match: "resource",
					value: "retired-project",
					serviceName: "legacy-api",
					updatedAt: NOW,
				},
			],
		})
		scene(
			{ update: pageUpdate, view },
			given(populated({ groupBy: "region" }, gone)),
			resolveTheme,
			expectView(role("table", { name: "Service links" })).toExist(),
			expectView(text("retired-project")).toExist(),
			expectView(
				role("button", { name: "Change the service of retired-project: legacy-api" }),
			).toExist(),
		)
	})

	test("the rail offers the services cost splits by, and none when nothing is linked", () => {
		const facets = (service: ReadonlyArray<string>) => {
			const model = populated({ groupBy: "resource" })
			const rows = (keys: ReadonlyArray<string>) =>
				Arr.map(keys, (key) => ({ key, cost: 1, previousCost: 0 }))
			return pageUpdate(
				model,
				Message.CompletedLoadFacets({
					key: model.facets.key ?? "",
					result: Result.succeed({
						cloud_service: rows(["Functions"]),
						provider: rows(["vercel"]),
						service_category: rows(["Compute"]),
						region: rows(["iad1"]),
						resource: rows(["example-web"]),
						account: rows(["team_1"]),
						service: rows(service),
					}),
				}),
			).model
		}
		scene(
			{ update: pageUpdate, view },
			given(facets(["storefront", ""])),
			resolveTheme,
			expectView(role("checkbox", { name: "storefront" })).toExist(),
		)
		scene(
			{ update: pageUpdate, view },
			given(facets([""])),
			resolveTheme,
			expectView(role("checkbox", { name: "storefront" })).not.toExist(),
		)
	})
	test("while the links are unread the table claims no link, and Try again reads a failed read again", () => {
		const unread = populated({ groupBy: "resource" })
		const pending = { ...unread, serviceLinks: AsyncData.Loading() }
		scene(
			{ update: pageUpdate, view },
			given(pending),
			resolveTheme,
			expectView(role("columnheader", { name: "Resource" })).toExist(),
			expectView(role("button", { name: "Link example-docs to a service" })).not.toExist(),
		)
		const failed = pageUpdate(
			pending,
			Message.CompletedLoadServiceLinks({ result: Result.fail(toLoadFailure("unread")) }),
		).model
		const retried = pageUpdate(failed, Message.ClickedRetry())
		expect(Arr.map(retried.commands ?? [], ({ name }) => name)).toContain("FetchCostServiceLinks")
		// A read that answered is not asked for again.
		const answered = pageUpdate(unread, Message.ClickedRetry())
		expect(Arr.map(answered.commands ?? [], ({ name }) => name)).not.toContain("FetchCostServiceLinks")
	})
	test("a failed read of the service names says so, and the next open reads them again", () => {
		const failed = fold(populated({ groupBy: "resource" }), [
			Message.ClickedLinkRow({ target: DOCS_TARGET }),
			Message.GotLinkDialogMessage({
				message: LinkDialog.Message.CompletedFetchServices({
					result: Result.fail(toLoadFailure("unread")),
				}),
			}),
		])
		const reopened = pageUpdate(failed, Message.ClickedLinkRow({ target: DOCS_TARGET }))
		expect(Arr.map(reopened.commands ?? [], ({ name }) => name)).toContain("FetchCostLinkServiceNames")
		const answered = fold(reopened.model, [
			Message.GotLinkDialogMessage({
				message: LinkDialog.Message.CompletedFetchServices({ result: Result.succeed(["docs-site"]) }),
			}),
		])
		const again = pageUpdate(answered, Message.ClickedLinkRow({ target: DOCS_TARGET }))
		expect(Arr.map(again.commands ?? [], ({ name }) => name)).not.toContain("FetchCostLinkServiceNames")
	})
})
