// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** Prometheus and WarpStream's card on fixture data, for its parity and behaviour tests and the lab. */
import { ScrapeTargetId } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Layer, Option, Schema } from "effect"
import { ShowToast } from "../../../app-requests"
import { ScrapeTargets } from "../../../queries/integrations"
import { INTEGRATIONS_NOW } from "../fixture-data"
import { RetryStatuses } from "../hub-messages"
import { PrometheusCardDef, type PrometheusCardProps, prometheusCardImpl } from "./prometheus"
import {
	DeleteScrapeTarget,
	formOfTarget,
	initPrometheusCard,
	type PrometheusCardModel,
	ProbeScrapeTarget,
	RefreshScrapeChecks,
	SaveScrapeTarget,
	ScrapeTargetChecks,
	ToggleScrapeTarget,
} from "./prometheus-model"
import { type PrometheusCase, TARGETS } from "./prometheus-states"

const idOf = Schema.decodeSync(ScrapeTargetId)

export const prometheusProps = (c: PrometheusCase): PrometheusCardProps => ({
	integration: c.integration ?? "prometheus",
	orgId: "org_parity",
	timeZone: "UTC",
	nowMs: INTEGRATIONS_NOW,
	grants: c.grants ?? Policy.allPermissions,
	isStarting: false,
	isAttemptOut: false,
	disconnect: { open: false, isPending: false },
	connectedVersion: 0,
	focusId: c.focusId ?? null,
})

/** The list and checks answering as `case` has them (never, while loading); writes never answer. */
export const prometheusLayer = (c: PrometheusCase) =>
	Layer.mergeAll(
		ScrapeTargets.toLayer(() =>
			c.status === undefined
				? Effect.never
				: "ok" in c.status
					? Effect.succeed(c.status.ok)
					: Effect.fail(c.status.failed),
		),
		ScrapeTargetChecks.toLayer(() =>
			c.checks === undefined
				? Effect.never
				: "ok" in c.checks
					? Effect.succeed(c.checks.ok)
					: Effect.fail(c.checks.failed),
		),
		RefreshScrapeChecks.toLayer(() => Effect.void),
		ProbeScrapeTarget.toLayer(() => Effect.never),
		ToggleScrapeTarget.toLayer(() => Effect.never),
		SaveScrapeTarget.toLayer(() => Effect.never),
		DeleteScrapeTarget.toLayer(() => Effect.never),
		ShowToast.toLayer(() => Effect.void),
		RetryStatuses.toLayer(() => Effect.void),
	)

/** The card as `case` left it: a target selected, a toggle or probe out, a dialog open. */
export const prometheusModelOf = (c: PrometheusCase): PrometheusCardModel => {
	const base = initPrometheusCard()
	const edited = Option.getOrUndefined(Arr.findFirst(TARGETS, (target) => target.id === c.edit))
	return {
		...base,
		selectedId: c.selected === undefined ? null : idOf(c.selected),
		toggling: c.toggling === undefined ? [] : [idOf(c.toggling)],
		probing: c.probing === undefined ? [] : [idOf(c.probing)],
		...Option.match(Option.fromUndefinedOr(edited), {
			onNone: () => undefined,
			onSome: (edited) => ({
				isFormOpen: true,
				editingId: edited.id,
				form: formOfTarget(edited),
				isSaving: c.saving === true,
			}),
		}),
		...Option.match(Option.fromUndefinedOr(c.deleting), {
			onNone: () => undefined,
			onSome: (deleting) => ({
				isDeleteOpen: true,
				deleteId: idOf(deleting.id),
				isDeleting: deleting.pending,
			}),
		}),
	}
}

export const seededPrometheusCard = (c: PrometheusCase) =>
	PrometheusCardDef.make({ ...prometheusCardImpl, init: ($) => $.set(prometheusModelOf(c)) })
