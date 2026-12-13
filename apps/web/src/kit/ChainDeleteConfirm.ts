// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { V2EscalationChain } from "@maple/domain/http/v2"
import { pluralize } from "@maple/ui/lib/format"
import { Typography } from "@maple/views/kit/Typography"
import { Number as Num, Array as Arr, Option } from "effect"

// `page/alerts/shared/chain-delete-confirm` (Effect UI), same markup.

export type ChainDeleteConfirm<M> = Readonly<{
	/** A rule still starts the chain: the API refuses the delete, so the confirm holds it. */
	isInUse: boolean
	description: string
	/** The rules that start it by name; ones this tab has not loaded are counted. */
	ruleList: View.Content<M> | null
}>

/**
 * What a chain's delete confirm says: the rules that start it, which the API makes move off it
 * first, and Delete held while there are any.
 */
export const chainDeleteConfirm = <M>(
	h: Html.H<M>,
	chain: Option.Option<Pick<V2EscalationChain, "rule_ids">>,
	rules: ReadonlyArray<{ readonly id: string; readonly name: string }> | null,
): ChainDeleteConfirm<M> => {
	const ruleIds: ReadonlyArray<string> = Option.match(chain, {
		onNone: () => [],
		onSome: (found) => found.rule_ids,
	})
	const names = Arr.map(
		Arr.filter(rules ?? [], (rule) => Arr.some(ruleIds, (id) => id === rule.id)),
		(rule) => rule.name,
	)
	if (ruleIds.length === 0)
		return {
			isInUse: false,
			description: "Escalations already running finish on their own copy. This cannot be undone.",
			ruleList: null,
		}
	return {
		isInUse: true,
		description:
			ruleIds.length === 1
				? "This rule would stop escalating. Remove the chain from its severity tiers first."
				: "These rules would stop escalating. Remove the chain from their severity tiers first.",
		ruleList: h.ul
			.class("list-disc space-y-1 pl-5")
			.children(
				...Arr.map(names, (ruleName) =>
					h.li.key(ruleName).children(Typography(h, { size: "sm" }).children(ruleName)),
				),
				ruleIds.length > names.length &&
					h.li.children(
						Typography(h, { size: "sm", tone: "muted" }).children(
							names.length === 0
								? `${ruleIds.length} ${pluralize(ruleIds.length, "rule")}`
								: `and ${Num.subtract(ruleIds.length, names.length)} more`,
						),
					),
			),
	}
}
