// Baselines: the Foldkit AWS card's HTML per state (every connection condition, its setup by method,
// Edit data, modules, removed stacks and its own disconnect dialog), written while the Foldkit page
// still renders. The card's view is one element; it is wrapped in a `display: contents` div as the
// other providers' baselines are, so the native card's root matches.
import type { V2AwsIngest, V2AwsSetup } from "@maple/domain/http/v2"
import { foldkitHtml } from "@maple/views/parity/render"
import * as FoldkitDialog from "@maple/views/ui/dialog"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Record as Rec } from "effect"
import { AsyncData } from "foldkit"
import { awaitHighlighter } from "@maple/views/lib/highlight"
import { beforeAll, describe, expect, it } from "vitest"
import { AwsDisconnect } from "../../../../page/infra-integrations/aws/integration/aws"
import type { Message } from "../../../../page/integrations/message"
import type { Model } from "../../../../page/integrations/model"
import { cardView } from "../../../../page/integrations/view"
import { foldkitModelOf } from "../detail/foldkit-model"
import { AWS_STATES, type AwsCase } from "./aws-states"

type Answer<A> = Readonly<{ ok: A }> | Readonly<{ failed: LoadFailure }> | undefined

const asData = <A>(answer: Answer<A>): AsyncData.AsyncData<A, LoadFailure> =>
	answer === undefined
		? AsyncData.Loading()
		: "ok" in answer
			? AsyncData.Success({ data: answer.ok })
			: AsyncData.Failure({ error: answer.failed })

/** The card as the case leaves it, every read settled as the case answers it. */
export const awsFoldkitModelOf = (c: AwsCase): Model => {
	const entered = foldkitModelOf({
		integration: "aws",
		statuses: c.status === undefined ? {} : { aws: c.status },
		...(c.grants !== undefined && { grants: c.grants }),
	})
	const status = c.status !== undefined && "ok" in c.status ? c.status.ok : null
	const streaming = Arr.filter(
		status?.connections ?? [],
		(connection) => connection.verified_at !== null && connection.metric_stream !== null,
	)
	const ingest = Rec.fromEntries(
		Arr.map(streaming, (connection): readonly [string, Keyed<V2AwsIngest, LoadFailure>] => [
			connection.id,
			{ key: `ingest-${connection.id}`, data: asData<V2AwsIngest>(c.ingest?.[connection.id]) },
		]),
	)
	const card = entered.awsCard
	return {
		...entered,
		awsCard: {
			...card,
			ingest,
			setupId: c.setup?.id ?? null,
			setup:
				c.setup === undefined
					? card.setup
					: { key: "setup", data: asData<V2AwsSetup>(c.setup.answer) },
			method: c.setup?.method ?? "cloudshell",
			checking: Arr.map(c.checking ?? [], (id) => ({ id, quiet: false })),
			metrics: c.metrics ?? card.metrics,
			moduleSave: c.moduleSave ?? card.moduleSave,
			removed: c.removed ?? [],
			disconnect:
				c.disconnect === undefined
					? null
					: c.disconnect.isPending
						? AwsDisconnect.Disconnecting({ id: c.disconnect.id })
						: AwsDisconnect.Confirming({ id: c.disconnect.id }),
			// Settled open, as the kit's dialog baselines draw it (no opening transition frame).
			disconnectDialog: FoldkitDialog.init("aws-disconnect", "alert-dialog", {
				isOpen: c.disconnect !== undefined,
			}),
		},
	}
}

describe("AWS card baselines", () => {
	// The setup files are drawn highlighted, once the highlighter loaded, as a person sees them.
	beforeAll(() => Effect.runPromise(awaitHighlighter))

	it.each(AWS_STATES)("draws %s", async (name, c) => {
		const html = await foldkitHtml<Message>((h) =>
			h.div([h.Class("contents")], cardView(h, awsFoldkitModelOf(c), "aws", "UTC")),
		)
		await expect(html).toMatchFileSnapshot(`__parity__/aws-${name}.html`)
	})
})
