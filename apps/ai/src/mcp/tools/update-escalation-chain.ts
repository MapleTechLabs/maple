import { McpInvalidInputError, type McpToolFamilyBuilder } from "./types"
import { Effect, Schema, String as Str, Option } from "effect"
import { EscalationChainUpdateRequest } from "@maple/domain/http"
import { EscalationChainsService } from "@maple/backend-alerting/EscalationChainsService"
import { CurrentMcpTenant } from "../tenant"
import {
	chainBlocks,
	invalidChainRequest,
	StepsInput,
	stepsParameterDescription,
	toEscalationChainRow,
	targetDirectory,
	toStepsRequest,
	updateChainErrors,
} from "../lib/escalation-chains"
import * as P from "../lib/params"
import { doc } from "../lib/tool-doc"

const decodeUpdateRequest = Schema.decodeUnknownEffect(EscalationChainUpdateRequest)

export const updateEscalationChainAction = (family: McpToolFamilyBuilder<"manage_escalation_chain">) =>
	family.action("update", {
		description:
			"Change an escalation chain's name, steps, repeats or description. Pass only what changes; steps replaces every step. " +
			"Escalations already running finish on the steps they started with. Ids from list_escalation_chains.",
		parameters: Schema.Struct({
			chain_id: P.resourceId("escalationChain", "Escalation chain to change"),
			name: P.optionalText("New name"),
			steps: P.optionalJson(StepsInput, `Replaces every step. ${stepsParameterDescription}`),
			repeat_count: P.optionalNumber("Extra passes over the whole chain after the first, 0 to 5"),
			description: P.optionalText('New notes, or "none" to clear them'),
		}),
		hints: { readOnly: false, destructive: false, idempotent: true },
		permission: "oncall:manage",
		handler: Effect.fn("McpTool.updateEscalationChain")(function* (params) {
			const chainId = yield* P.decodeResourceId("escalationChain", "chain_id")(params.chain_id)
			const steps = params.steps === undefined ? undefined : yield* toStepsRequest(params.steps)
			if (
				params.name === undefined &&
				steps === undefined &&
				params.repeat_count === undefined &&
				params.description === undefined
			) {
				return yield* new McpInvalidInputError({
					message: "Nothing to change: pass name, steps, repeat_count or description.",
					parameter: "steps",
				})
			}
			const request = yield* decodeUpdateRequest({
				...Option.match(Option.fromUndefinedOr(params.name), {
					onNone: () => undefined,
					onSome: (name) => ({ name }),
				}),
				...Option.match(Option.fromUndefinedOr(steps), {
					onNone: () => undefined,
					onSome: (steps) => ({ steps }),
				}),
				...Option.match(Option.fromUndefinedOr(params.repeat_count), {
					onNone: () => undefined,
					onSome: (repeat_count) => ({ repeatCount: repeat_count }),
				}),
				// "none" clears the notes, as escalation_chain_id does on the rule tools.
				...Option.match(Option.fromUndefinedOr(params.description), {
					onNone: () => undefined,
					onSome: (description) => ({
						description: Str.toLowerCase(Str.trim(description)) === "none" ? null : description,
					}),
				}),
			}).pipe(Effect.mapError(invalidChainRequest))
			const tenant = yield* CurrentMcpTenant
			const chains = yield* EscalationChainsService
			const chain = yield* chains
				.update(tenant.orgId, tenant.userId, tenant.permissions, chainId, request)
				.pipe(Effect.catchTags(updateChainErrors))
			const directory = yield* targetDirectory(tenant.orgId)
			return { chain: toEscalationChainRow(chain, directory) }
		}),
		render: (output) => ({
			title: "Escalation Chain Updated",
			blocks: chainBlocks(output.chain),
			next: [doc.next("list_escalation_chains", {}, "every chain and the rules using it")],
		}),
	})
