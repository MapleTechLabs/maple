import { OrgId } from "@maple/domain"
import { SecurityAuditTargetId } from "@maple/domain/security-audit"
import {
	IntegrationsPersistenceError,
	SecurityFindingsForbiddenError,
	SecurityFindingsListResponse,
	SecurityPostureDisabledError,
} from "@maple/domain/http"
import { toLoadFailure } from "@maple/views/data/load-failure"
import { MountNetworkAutoRetry } from "@maple/views/ui/error-state"
import { Array as Arr, Result, Schema } from "effect"
import {
	all,
	Command,
	expect as expectView,
	given,
	Mount,
	nth,
	role,
	scene,
	text,
	withViewInputs,
} from "foldkit/scene"
import { describe, expect, test } from "vitest"
import { clearFindings, partialFindings, populatedFindings } from "../../../lab/security-findings-fixture"
import { AppRoute, hrefOf } from "../../../route"
import type { SecurityAllFindingsSearch } from "../../../route/search"
import type { PageContext } from "../../contract"
import { FetchFirstPage, FetchNextPage, ReadFindingsClock } from "./command"
import { type FindingsPage, Message, type Model } from "./model"
import { init, update } from "./update"
import { view as pageView } from "./view"

const context: PageContext = {
	orgId: Schema.decodeSync(OrgId)("org_acme"),
	pinnedNamespace: null,
	timeZone: "UTC",
	hasSecurityPosture: true,
}
const NOW = Date.UTC(2026, 11, 1, 12, 0)
const routeOf = (search: SecurityAllFindingsSearch = {}) => AppRoute.SecurityFindings({ search })
const pageUpdate = (model: Model, message: Message) => update(model, message, context)
const view = withViewInputs(pageView, { context })()

const answeredWith = (
	result: Result.Result<FindingsPage, ReturnType<typeof toLoadFailure>>,
	search: SecurityAllFindingsSearch = {},
): Model =>
	Arr.reduce(
		[
			() => Message.ReadClock({ nowMs: NOW }),
			(model: Model) => Message.CompletedFetchFirstPage({ key: model.firstPage.key ?? "", result }),
		],
		init(routeOf(search), context).model,
		(model, toMessage) => pageUpdate(model, toMessage(model)).model,
	)
const loaded = (page: FindingsPage, search: SecurityAllFindingsSearch = {}) =>
	answeredWith(Result.succeed(page), search)

describe("security all findings", () => {
	test("opening the page reads the clock, then the first page once, under the key it waits on", () => {
		const opened = init(routeOf(), context)
		const key = opened.model.firstPage.key ?? ""
		expect(key).not.toBe("")
		const requests = (commands: ReadonlyArray<{ readonly name: string; readonly args?: unknown }>) =>
			Arr.map(commands, ({ name, args }) => ({ name, args }))
		expect(requests(opened.commands ?? [])).toEqual(
			requests([ReadFindingsClock(), FetchFirstPage({ key, search: {} })]),
		)
	})

	test("while the first page loads, no table or empty state shows", () => {
		scene(
			{ update: pageUpdate, view },
			given(init(routeOf(), context).model),
			expectView(role("table", { name: "Security findings" })).toBeAbsent(),
			expectView(text("No open findings")).toBeAbsent(),
		)
	})

	test("every source's findings list in one table, worst first, each linking to its source page", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedFindings(NOW))),
			// Row 0 is the header.
			expectView(nth(all.role("row"), 1)).toContainText("SQL injection in the orders export filter"),
			expectView(nth(all.role("row"), 1)).toContainText("Critical"),
			expectView(nth(all.role("row"), 6)).toContainText("Node.js 18.19.0"),
			expectView(role("link", { name: "SQL injection in the orders export filter" })).toHaveAttr(
				"href",
				hrefOf(
					AppRoute.SecurityFinding({
						targetId: Schema.decodeSync(SecurityAuditTargetId)(
							"5ec0a0d1-0000-4000-8000-000000000001",
						),
						fingerprint: "sqli-orders-export",
					}),
				),
			),
			expectView(
				role("link", { name: "undici 6.19.2: Use of insufficiently random values" }),
			).toHaveAttr(
				"href",
				hrefOf(
					AppRoute.SecurityDependencies({
						search: { repo: "5ec0a0d1-0000-4000-8000-0000000000aa" },
					}),
				),
			),
			expectView(
				role("link", {
					name: "EC2 instance is querying a domain associated with cryptocurrency mining",
				}),
			).toHaveAttr(
				"href",
				hrefOf(
					AppRoute.SecurityCloudFinding({
						search: {
							connection: "8a3c6f1e-6b8f-4e6b-9a1e-2f4c5d6e7f80",
							region: "us-east-1",
							source: "guardduty",
							id: "9ac3f1",
						},
					}),
				),
			),
			expectView(role("link", { name: "CVE-2024-38063 on 14 devices" })).toHaveAttr(
				"href",
				hrefOf(AppRoute.SecurityDevices()),
			),
			// Telemetry findings have no stored first sighting.
			expectView(nth(all.role("row"), 2)).toContainText("Not tracked"),
			expectView(nth(all.role("row"), 1)).toContainText("12d"),
		)
	})

	test("All findings leads the Security rail", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(populatedFindings(NOW))),
			expectView(role("link", { name: "All findings" })).toHaveAttr(
				"href",
				hrefOf(AppRoute.SecurityFindings({ search: {} })),
			),
		)
	})

	test("a source that could not be read says so, and one not set up is named under the list", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(partialFindings(NOW))),
			expectView(text("Couldn't read Cloud")).toExist(),
			expectView(
				text("Not set up yet: Devices. Their findings join this list once they are."),
			).toExist(),
		)
	})

	test("with every source clear the page says so", () => {
		scene(
			{ update: pageUpdate, view },
			given(loaded(clearFindings(NOW))),
			expectView(text("No open findings")).toExist(),
			expectView(text("Every source that was read is clear.")).toExist(),
			expectView(role("table", { name: "Security findings" })).toBeAbsent(),
		)
	})

	test("a filter that matches nothing offers to clear it, which navigates to the unfiltered list", () => {
		const filtered = loaded(clearFindings(NOW), { source: "cloud" })
		scene(
			{ update: pageUpdate, view },
			given(filtered),
			expectView(text("No open findings")).toBeAbsent(),
			expectView(role("button", { name: "Clear filters" })).toExist(),
		)
		expect(pageUpdate(filtered, Message.ClickedClearFilters()).outMessage).toMatchObject({
			url: hrefOf(routeOf()),
		})
	})

	test("a filter or a submitted search navigates; the request follows the URL", () => {
		const model = loaded(populatedFindings(NOW))
		expect(
			pageUpdate(model, Message.ChangedFilter({ filter: "severity", value: "high" })).outMessage,
		).toMatchObject({ url: hrefOf(routeOf({ severity: "high" })) })
		const typed = pageUpdate(model, Message.ChangedSearchText({ value: "  undici  " })).model
		expect(pageUpdate(typed, Message.SubmittedSearch()).outMessage).toMatchObject({
			url: hrefOf(routeOf({ q: "undici" })),
		})
	})

	test("a page with more findings loads the next one from its offset", () => {
		const first = Schema.decodeSync(SecurityFindingsListResponse)({
			...Schema.encodeSync(SecurityFindingsListResponse)(populatedFindings(NOW)),
			total: 60,
			nextOffset: 6,
		})
		const model = loaded(first)
		const next = pageUpdate(model, Message.ClickedLoadMore())
		const key = model.firstPage.key ?? ""
		expect(Arr.map(next.commands ?? [], ({ name, args }) => ({ name, args }))).toEqual(
			Arr.map(
				[FetchNextPage({ key, generation: model.laterPages.generation, search: {}, offset: 6 })],
				({ name, args }) => ({ name, args }),
			),
		)
	})

	test("an org outside the rollout is told so, not shown an error", () => {
		scene(
			{ update: pageUpdate, view },
			given(
				answeredWith(
					Result.fail(toLoadFailure(new SecurityPostureDisabledError({ message: "Not enabled" }))),
				),
			),
			expectView(text("All findings is not enabled for this organization")).toExist(),
			expectView(role("button", { name: "Retry" })).toBeAbsent(),
		)
	})

	test("a viewer without security access is told who can open it", () => {
		scene(
			{ update: pageUpdate, view },
			given(
				answeredWith(
					Result.fail(
						toLoadFailure(
							new SecurityFindingsForbiddenError({ message: "Missing security:manage" }),
						),
					),
				),
			),
			expectView(text("Security is visible to org admins and engineers only")).toExist(),
		)
	})

	test("a failed read is an error that retries into the findings", () => {
		const failed = answeredWith(
			Result.fail(toLoadFailure(new IntegrationsPersistenceError({ message: "Database unavailable" }))),
		)
		const key = pageUpdate(failed, Message.ClickedRetry()).model.firstPage.key ?? ""
		scene(
			{ update: pageUpdate, view },
			given(failed),
			expectView(text("Couldn't load security findings")).toExist(),
			Mount.resolve(
				MountNetworkAutoRetry({ retryKey: JSON.stringify(Message.ClickedRetry()) }),
				Message.ClickedRetry(),
			),
			Command.resolve(ReadFindingsClock(), Message.ReadClock({ nowMs: NOW })),
			Command.resolve(
				FetchFirstPage({ key, search: {} }),
				Message.CompletedFetchFirstPage({ key, result: Result.succeed(populatedFindings(NOW)) }),
			),
			Mount.expectEnded(MountNetworkAutoRetry),
			expectView(role("table", { name: "Security findings" })).toExist(),
		)
	})
})
