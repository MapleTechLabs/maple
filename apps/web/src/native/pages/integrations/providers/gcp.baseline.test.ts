// Baselines: the Foldkit Google Cloud card's HTML per state (the card, its removal dialogs and the
// configure wizard), written while the Foldkit page still renders. The card draws several siblings;
// an Effect UI view has one root, so each baseline wraps them in a `display: contents` div, as the
// native card does (intended: a framework limit, no layout change).
import type { V2GcpConnector } from "@maple/domain/http/v2"
import { foldkitHtml } from "@maple/views/parity/render"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import { Array as Arr, Result } from "effect"
import { AsyncData } from "foldkit"
import { describe, expect, it } from "vitest"
import { GcpMessage } from "../../../../page/infra-integrations/gcp/integration/gcp"
import {
	CONFIGURE_DIALOG_ID,
	initConfigure,
	initConfirm,
} from "../../../../page/infra-integrations/gcp/integration/gcp-configure"
import type { ConfigureModel } from "../../../../page/infra-integrations/gcp/integration/gcp-configure-schema"
import { neverReported } from "../../../../page/infra-integrations/gcp/integration/update-gcp"
import { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf, sendAll } from "../detail/foldkit-model"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { type GcpAnswer, type GcpCase, type GcpConfigureCase, GCP_STATES } from "./gcp-states"

const settled = <A>(answer: GcpAnswer<A> | undefined): Keyed<A, LoadFailure> => ({
	key: "parity",
	data:
		answer === undefined
			? AsyncData.Loading()
			: "ok" in answer
				? AsyncData.Success({ data: answer.ok })
				: AsyncData.Failure({ error: answer.failed }),
})

const connectorsOf = (model: Model): ReadonlyArray<V2GcpConnector> => {
	const data = model.statuses.gcp.data
	return data._tag === "Success" ? data.data.connectors : []
}

const find = (model: Model, n: number | undefined): V2GcpConnector | undefined =>
	connectorsOf(model)[(n ?? 1) - 1]

/** The band's reads answered as the case has them, under the keys they went out with. */
const bandMessages = (model: Model, c: GcpCase): ReadonlyArray<Message> => {
	const band = c.band ?? {}
	const card = model.gcpCard
	const result = <A>(answer: GcpAnswer<A>) =>
		"ok" in answer ? Result.succeed(answer.ok) : Result.fail(answer.failed)
	return Arr.map(
		Arr.filter(
			[
				band.logVolume === undefined
					? null
					: GcpMessage.CompletedGcpLogVolume({
							key: card.logVolume.key ?? "",
							result: result(band.logVolume),
						}),
				band.fleet === undefined
					? null
					: GcpMessage.CompletedGcpFleet({ key: card.fleet.key ?? "", result: result(band.fleet) }),
				band.inventory === undefined
					? null
					: GcpMessage.CompletedGcpInventory({
							key: card.inventory.key ?? "",
							result: result(band.inventory),
						}),
			],
			(message) => message !== null,
		),
		(message) => Message.GotGcpMessage({ message }),
	)
}

const configureOf = (model: Model, c: GcpConfigureCase): ConfigureModel | null => {
	const connector = find(model, c.connector)
	if (connector === undefined) return null
	const data = model.statuses.gcp.data
	const metrics = data._tag === "Success" ? data.data.metrics_available : true
	const base = initConfigure(
		{ _tag: "Connection", id: connector.id, stage: "choose" },
		connectorsOf(model),
		metrics,
	)
	return {
		...base,
		dialog: FoldkitDialog.init(CONFIGURE_DIALOG_ID, "dialog", { isOpen: true }),
		chooseFlags: { ...base.chooseFlags, ...c.flags },
		filter: c.filter ?? base.filter,
		isFilterOpen: c.isFilterOpen === true,
		confirm: FoldkitDialog.init(initConfirm().id, "alert-dialog", { isOpen: c.isConfirmOpen === true }),
		isSaving: c.isSaving === true,
		method: c.method ?? "script",
		connectionStage: c.stage === "method" ? "method" : "choose",
		rerun: c.stage === "choose" ? null : false,
		opened:
			c.stage === "apply" && c.opened !== undefined
				? {
						at: INTEGRATIONS_NOW - c.opened.msAgo,
						rerun: c.opened.rerun,
						seen: connector.setup_reported_at,
					}
				: null,
		sinkExisted: connector.applied_logs_enabled === true,
		scripts: c.stage === "apply" ? settled(c.scripts) : { key: null, data: AsyncData.Idle() },
		isScriptExpanded: c.isScriptExpanded === true,
		isPromptShown: c.prompt !== undefined,
		promptCopied: c.prompt ?? null,
		isConfirmingRemoval: c.isConfirmingRemoval === true,
	}
}

export const gcpFoldkitModelOf = (c: GcpCase): Model => {
	const entered = foldkitModelOf({
		integration: "gcp",
		statuses: c.status === undefined ? {} : { gcp: c.status },
	})
	const answered = sendAll(entered, bandMessages(entered, c))
	const card = answered.gcpCard
	const disconnect = c.disconnect
	const target = disconnect === undefined ? undefined : find(answered, disconnect.connector)
	const quiet = target !== undefined && neverReported(target)
	return {
		...answered,
		gcpCard: {
			...card,
			removed: c.removed ?? [],
			workloadFilter:
				c.workloadFilter === undefined
					? card.workloadFilter
					: {
							...card.workloadFilter,
							values: [c.workloadFilter.value],
							highlightedIndex: c.workloadFilter.index,
						},
			...(target !== undefined && {
				disconnectId: target.id,
				disconnectDialog: FoldkitDialog.init("gcp-disconnect", quiet ? "alert-dialog" : "dialog", {
					isOpen: true,
				}),
				isDisconnecting: disconnect?.isPending === true,
				scripts: quiet ? { key: null, data: AsyncData.Idle() } : settled(disconnect?.scripts),
				isScriptShown: disconnect?.isScriptShown === true,
			}),
			...(c.isDismissOpen === true && {
				dismissingId: c.removed?.[0]?.id ?? null,
				dismissDialog: FoldkitDialog.init("gcp-dismiss-cleanup", "alert-dialog", { isOpen: true }),
			}),
			configure: c.configure === undefined ? null : configureOf(answered, c.configure),
		},
	}
}

describe("Google Cloud card baselines", () => {
	it.each(GCP_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>((h) =>
			h.div([h.Class("contents")], cardView(h, gcpFoldkitModelOf(c), "gcp", "UTC")),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/gcp-${name}.html`)
	})
})
