// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Escalation chain reads: one chain, and the on-call schedules a step can page. */
import { EscalationChainId } from "@maple/domain/http"
import { V2EscalationChain, V2OnCallSchedule } from "@maple/domain/http/v2"
import { Command, Query } from "effect/ui"
import { Effect, Schema } from "effect"
import { LoadFailure } from "@maple/views/data/load-failure"
import { retrieveEscalationChain } from "../pages/alerts/model/shared/escalation-chains"
import { listOnCallSchedules } from "../pages/alerts/model/shared/oncall-schedules"
import { OnCallSchedulesTag } from "./oncall"

/** Every read of escalation chains; a chain write invalidates it. */
export const EscalationChainsTag = Query.Tag("escalationChains")

/** One escalation chain. */
export class RetrieveEscalationChain extends Query.Service<RetrieveEscalationChain>()(
	"maple/RetrieveEscalationChain",
	{
		args: { orgId: Schema.String, chainId: EscalationChainId },
		success: V2EscalationChain,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [EscalationChainsTag],
	},
) {
	static readonly layer = this.toLayer(({ chainId }) => retrieveEscalationChain(chainId))
}

/** The org's on-call schedules, with who each pages now. */
export class ListOnCallSchedules extends Query.Service<ListOnCallSchedules>()("maple/ListOnCallSchedules", {
	args: { orgId: Schema.String },
	success: Schema.Array(V2OnCallSchedule),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [OnCallSchedulesTag],
}) {
	static readonly layer = this.toLayer(() => listOnCallSchedules)
}

/** Reads the chain again (Try again, or a refused delete whose rule list may have moved). */
export class RefreshEscalationChain extends Command.Service<RefreshEscalationChain>()(
	"escalationChains/Refresh",
	{ invalidates: () => [EscalationChainsTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}
