// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** AWS's card on fixture data, for its parity and behaviour tests and the lab. */
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Layer, Record as Rec } from "effect"
import { ShowToast } from "../../../app-requests"
import { AwsStatus } from "../../../queries/integrations"
import { TrackIntegration } from "../detail/detail-commands"
import type { ProviderCardProps } from "../detail/provider-card"
import { FAILURE } from "../detail/piece-states"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { AwsCardDef, awsCardImpl } from "./aws"
import {
	type AwsCardModel,
	type AwsIngestAnswer,
	AwsIngests,
	AwsSetupRead,
	CheckAwsConnection,
	CreateAwsConnection,
	DeleteAwsConnection,
	initAwsCard,
	RereadAws,
	RereadAwsSetup,
	UpdateAwsMetricStream,
	UpdateAwsModules,
	WriteAwsRemoved,
} from "./aws-model"
import type { AwsCase } from "./aws-states"

export const awsProps = (c: Pick<AwsCase, "grants">): ProviderCardProps => ({
	integration: "aws",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: false, isPending: false },
	connectedVersion: 0,
})

const answer = <A, E>(slot: Readonly<{ ok: A }> | Readonly<{ failed: E }> | undefined) =>
	slot === undefined ? Effect.never : "ok" in slot ? Effect.succeed(slot.ok) : Effect.fail(slot.failed)

/** Each ingest answer the case gives; one it leaves out keeps the whole read loading. */
const ingestAnswers = (c: AwsCase, ids: ReadonlyArray<string>) => {
	const given = c.ingest ?? {}
	if (!Arr.every(ids, (id) => given[id] !== undefined)) return Effect.never
	return Effect.succeed(
		Rec.fromEntries(
			Arr.map(ids, (id): readonly [string, AwsIngestAnswer] => {
				const slot = given[id]
				return [
					id,
					slot !== undefined && "ok" in slot
						? { _tag: "Read", ingest: slot.ok }
						: { _tag: "Failed", failure: slot?.failed ?? FAILURE },
				]
			}),
		),
	)
}

/** The reads answering as the case has them (never, while loading); writes never answer. */
export const awsLayer = (c: AwsCase) =>
	Layer.mergeAll(
		AwsStatus.toLayer(() => answer(c.status)),
		AwsSetupRead.toLayer(() => answer(c.setup?.answer)),
		AwsIngests.toLayer(({ ids }) => ingestAnswers(c, ids)),
		RereadAws.toLayer(() => Effect.void),
		RereadAwsSetup.toLayer(() => Effect.void),
		CheckAwsConnection.toLayer(() => Effect.never),
		UpdateAwsMetricStream.toLayer(() => Effect.never),
		UpdateAwsModules.toLayer(() => Effect.never),
		CreateAwsConnection.toLayer(() => Effect.never),
		DeleteAwsConnection.toLayer(() => Effect.never),
		WriteAwsRemoved.toLayer(() => Effect.void),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
		TrackIntegration.toLayer(() => Effect.void),
	)

/** The card as the case left it: its open setup, checks, edits, removed stacks and dialog. */
export const awsModelOf = (c: AwsCase): AwsCardModel => ({
	...initAwsCard(),
	setupId: c.setup?.id ?? null,
	method: c.setup?.method ?? "cloudshell",
	checking: Arr.map(c.checking ?? [], (id) => ({ id, quiet: false })),
	metrics: c.metrics ?? { _tag: "Idle" },
	moduleSave: c.moduleSave ?? { _tag: "Idle" },
	removed: c.removed ?? [],
	disconnect:
		c.disconnect === undefined
			? null
			: { id: c.disconnect.id, isOpen: true, isPending: c.disconnect.isPending },
})

export const seededAwsCard = (c: AwsCase) =>
	AwsCardDef.make({ ...awsCardImpl, init: ($) => $.set(awsModelOf(c)) })
