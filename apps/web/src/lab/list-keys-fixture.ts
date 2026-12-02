import * as Policy from "@maple/domain/policy"
import { Array as Arr } from "effect"
import type { PageContext } from "../page/contract"
import * as Dashboards from "../page/dashboards/list/update"
import { Message as DashboardsMessage } from "../page/dashboards/list/message"
import type { ListDashboard } from "../page/dashboards/list/model"
import { NOW } from "../page/kit/alert-test-rows"

// `/lab/list-keys`: each list page's Model as its reads would leave it, over a handful of fixture rows.

/** Feeds `messages` through a page's update, keeping only the Model. */
const fold = <Model, Message>(
	entered: Model,
	update: (model: Model, message: Message) => { readonly model: Model },
	messages: (model: Model) => ReadonlyArray<Message>,
): Model => Arr.reduce(messages(entered), entered, (model, message) => update(model, message).model)

const dashboard = (id: string, name: string, description: string, day: number): ListDashboard => ({
	id,
	name,
	description,
	tags: [],
	widgetCount: 8,
	readsShort: "Traces · Errors",
	readsFull: "Traces · Errors",
	glyph: "PulseIcon",
	createdAt: "2026-09-01T12:00:00.000Z",
	updatedAt: `2026-09-${day}T12:00:00.000Z`,
})

const DASHBOARDS = [
	dashboard("dash_platform", "Platform overview", "Cross-service health.", 30),
	dashboard("dash_payment", "Payment service health", "Capture latency and declines.", 28),
	dashboard("dash_checkout", "Checkout funnel", "Cart to order, step by step.", 25),
	dashboard("dash_search", "Search quality", "Latency, zero results and index lag.", 21),
	dashboard("dash_queues", "Queues and workers", "Depth, age and retries.", 14),
]

export const dashboardsFixture = (context: PageContext) => {
	const step = (model: Parameters<typeof Dashboards.update>[0], message: DashboardsMessage) =>
		Dashboards.update(model, message, context)
	return fold(Dashboards.init({ search: {} }, context).model, step, () => [
		DashboardsMessage.CompletedFetchSession({
			orgId: context.orgId,
			grants: Policy.grantsOf(["org:engineer"]),
		}),
		DashboardsMessage.CompletedReadClock({ nowMs: NOW, locale: "en-US" }),
		DashboardsMessage.CompletedLoadPreferences({ favorites: ["dash_payment"], sort: "updated" }),
		DashboardsMessage.UpdatedDashboards({ orgId: context.orgId, dashboards: DASHBOARDS }),
	])
}
