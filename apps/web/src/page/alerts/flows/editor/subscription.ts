import { Schema } from "effect"
import { Subscription } from "foldkit"
import type { Resources } from "../../../../platform/resources"
import type { PageSubscriptionInput } from "../../../contract"
import { destinationRows, ruleRows } from "../../../kit/alert-collections"
import { Message, type Model } from "./model"

const byOrg = { orgId: Schema.String }

/** The synced rules signal nodes pick from, and the destinations notify nodes send to. */
export const subscriptions = Subscription.make<PageSubscriptionInput<Model>, Message, Resources>()(
	(entry) => ({
		rules: entry(byOrg, {
			modelToDependencies: ({ context }) => ({ orgId: context.orgId }),
			dependenciesToStream: ({ orgId }) =>
				ruleRows(orgId, (rows) => Message.UpdatedRules({ orgId, rows })),
		}),
		destinations: entry(byOrg, {
			modelToDependencies: ({ context }) => ({ orgId: context.orgId }),
			dependenciesToStream: ({ orgId }) =>
				destinationRows(orgId, (rows) => Message.UpdatedDestinations({ orgId, rows })),
		}),
	}),
)
