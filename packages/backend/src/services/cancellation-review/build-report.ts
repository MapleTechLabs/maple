import {
	CancellationAppEvidence,
	CancellationBillingEvidence,
	CancellationCompanyEvidence,
	CancellationModelRequest,
	CancellationSnapshot,
	CancellationTelemetryEvidence,
} from "@maple/domain/http"
import { formatWarehouseDateTime } from "@maple/query-engine"
import {
	Cause,
	Duration,
	Effect,
	Option,
	Schema,
	String as Str,
	Array as Arr,
	Number as Num,
	Record as Rec,
} from "effect"
import { Env } from "@maple/backend/platform/Env"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { decodeUpstream, ensureOk } from "@maple/backend/services/billing/autumn-client"
import { stripeCustomerIdOf } from "@maple/backend/services/billing/billing-profile"
import { StripeClient } from "@maple/backend/services/billing/stripe-http"
import { CancellationReader } from "./CancellationReader"
import { otherOrgsOf, stripeFeedbackOf } from "./evidence"
import { CancellationAppEvidenceReader } from "./evidence-app"
import { CancellationBillingEvidenceReader } from "./evidence-billing"
import { CancellationCompanyEvidenceReader } from "./evidence-company"
import {
	type CancellationEvidenceInput,
	EVIDENCE_GRACE_MS,
	knownAtCancel,
	daysBeforeCancel,
} from "./evidence-input"
import { CancellationTelemetryEvidenceReader } from "./evidence-telemetry"
import { deriveSignals, ruleReason } from "./signals"
import { type CancellationReport } from "./report"
import { DAY_MS, WINDOW_DAYS, summarizeBilling } from "./snapshot"
import type { CancellationToReview } from "./CancellationReviewService"
import { makeReviewAccount } from "./review-account"
import { makeReviewActivity } from "./review-activity"

/**
 * How long any one source may take; a slow one is left out of the report. Every
 * read has one, so a review always ends well inside its claim's lease.
 */
const SOURCE_TIMEOUT = "30 seconds"

/** The org reads every other read waits on get less. */
const ORG_TIMEOUT = "10 seconds"

/**
 * Only what the billing section reads off Autumn's customer, so a field it does
 * not use changing type cannot cost the report its invoices. Autumn omits
 * `invoices` for a customer that has none.
 */
const CustomerBilling = Schema.Struct({
	balances: Schema.optionalKey(
		Schema.NullOr(
			Schema.Record(
				Schema.String,
				Schema.Struct({
					granted: Schema.optionalKey(Schema.NullOr(Schema.Number)),
					usage: Schema.optionalKey(Schema.NullOr(Schema.Number)),
					unlimited: Schema.optionalKey(Schema.NullOr(Schema.Boolean)),
				}),
			),
		),
	),
	invoices: Schema.optionalKey(
		Schema.NullOr(
			Schema.Array(
				Schema.Struct({ status: Schema.String, total: Schema.Number, createdAt: Schema.Number }),
			),
		),
	),
})

/** A source that could not be read in time is `null` in the report, never the end of it. */
const optional = <A, E>(
	name: string,
	read: Effect.Effect<A, E>,
	timeout: Duration.Input = SOURCE_TIMEOUT,
): Effect.Effect<A | null> =>
	read.pipe(
		Effect.timeout(timeout),
		Effect.map((value): A | null => value),
		Effect.catchCause((cause) =>
			Cause.hasInterruptsOnly(cause)
				? Effect.interrupt
				: Effect.logWarning("cancellation review could not read a source").pipe(
						Effect.annotateLogs({ source: name, error: summarizeCause(cause) }),
						Effect.as(null),
					),
		),
		Effect.withSpan("CancellationReviewService.readSource", {
			attributes: { "maple.cancellation.source": name },
		}),
	)

/**
 * An evidence section, checked against its schema: a reader that built a
 * bad value (a negative count) loses its section, not the whole report.
 */
const section = <S extends Schema.Top & { readonly DecodingServices: never }>(
	name: string,
	schema: S,
	read: Effect.Effect<S["Type"]>,
) => optional(name, read.pipe(Effect.flatMap((value) => Schema.decodeUnknownEffect(schema)(value))))

const daysRemaining = (expiresAt: number, nowMs: number) => {
	const remainingMs = Num.max(0, Num.subtract(expiresAt, nowMs))
	const wholeDays = Num.max(0, daysBeforeCancel(expiresAt, nowMs))
	return Num.remainder(remainingMs, DAY_MS) === 0 ? wholeDays : Num.increment(wholeDays)
}

export const makeCancellationReport = Effect.gen(function* () {
	const env = yield* Env
	const stripe = yield* StripeClient
	const reader = yield* CancellationReader
	const companyEvidence = yield* CancellationCompanyEvidenceReader
	const billingEvidence = yield* CancellationBillingEvidenceReader
	const appEvidence = yield* CancellationAppEvidenceReader
	const telemetryEvidence = yield* CancellationTelemetryEvidenceReader

	const { readOrg, readAdoption, orgLinks, readOtherOrgs, readIntegrations } =
		yield* makeReviewAccount(optional)
	const { readOwnOrg, readIngest, readVisits, readSessions, readAuditLog } = yield* makeReviewActivity
	/** What the customer told Stripe when cancelling; nothing to tell without a Stripe customer. */
	const readStripeFeedback = (customer: unknown, atMs: number) =>
		Option.match(stripeCustomerIdOf(customer), {
			onNone: () => Effect.succeed({ feedback: null, comment: null }),
			onSome: (customerId) =>
				stripe.listSubscriptions(customerId).pipe(
					Effect.flatMap(ensureOk),
					Effect.flatMap((response) => stripeFeedbackOf(response, atMs)),
				),
		})

	return Effect.fnUntraced(function* (job: CancellationToReview, response: unknown, nowMs: number) {
		const { orgId } = job
		// The moment the org decided, which for a scheduled cancellation is
		// well before the plan ends.
		const atMs = job.canceledAt ?? job.receivedAt
		// The org and its members first: the company section reads their email domains.
		const [ownOrgId, org] = yield* Effect.all(
			[optional("ownOrg", readOwnOrg, ORG_TIMEOUT), optional("org", readOrg(orgId), ORG_TIMEOUT)],
			{ concurrency: 2 },
		)
		const input: CancellationEvidenceInput = {
			orgId,
			atMs,
			autumnCustomer: response,
			stripeCustomerId: Option.getOrNull(stripeCustomerIdOf(response)),
			ownOrgId,
			members: org?.members ?? null,
		}
		const [
			sessions,
			audit,
			stripeFeedback,
			company,
			billingHistory,
			app,
			telemetry,
			ingest,
			visits,
			adoption,
			billing,
			integrations,
			otherOrgs,
		] = yield* Effect.all(
			[
				// First: the slowest, and the ones the model leans on most.
				optional("sessions", readSessions(orgId, atMs, ownOrgId)),
				optional("auditLog", readAuditLog(orgId, atMs)),
				optional("stripeFeedback", readStripeFeedback(response, atMs)),
				section("company", CancellationCompanyEvidence, companyEvidence.read(input)),
				section("billingHistory", CancellationBillingEvidence, billingEvidence.read(input)),
				section("app", CancellationAppEvidence, appEvidence.read(input)),
				section("telemetry", CancellationTelemetryEvidence, telemetryEvidence.read(input)),
				optional("ingest", readIngest(orgId, atMs)),
				optional("visits", readVisits(orgId, atMs, ownOrgId)),
				optional("adoption", readAdoption(orgId)),
				optional(
					"billing",
					decodeUpstream(CustomerBilling, response).pipe(
						Effect.map(({ balances, invoices }) =>
							summarizeBilling({
								balances: balances ?? {},
								// A review run at the plan's end must not read the invoices after the decision.
								invoices: Arr.filter(invoices ?? [], (invoice) =>
									knownAtCancel(atMs, invoice.createdAt),
								),
							}),
						),
					),
				),
				optional("integrations", readIntegrations(orgId)),
				org?.members == null
					? Effect.succeed(null)
					: optional("otherOrgs", readOtherOrgs(orgId, org.members)),
			],
			// A Worker keeps six connections open at once, and the sections fan out.
			{ concurrency: 4 },
		)
		const snapshot = new CancellationSnapshot({
			plan: {
				planId: job.planId,
				phase: job.phase,
				trial: job.trial,
				pastDue: job.pastDue,
				tenureDays: job.startedAt === null ? null : Num.max(0, daysBeforeCancel(atMs, job.startedAt)),
				daysUntilEnd:
					job.phase === "ended"
						? 0
						: job.expiresAt === null
							? null
							: daysRemaining(job.expiresAt, nowMs),
			},
			org:
				org === null
					? null
					: {
							ageDays:
								org.info.createdAtMs === null
									? null
									: Num.max(0, daysBeforeCancel(atMs, org.info.createdAtMs)),
							members: org.members === null ? null : org.members.length,
							everReceivedData:
								org.state?.firstDataReceivedAt != null ||
								(ingest !== null && ingest.daysSinceLastData !== null),
							supportChannel: org.supportChannels > 0,
						},
			ingest,
			visits,
			adoption,
			billing,
		})

		const reason = ruleReason(snapshot)
		const signals = deriveSignals(snapshot)
		const modelRead = yield* reader.read(
			new CancellationModelRequest({
				snapshot,
				ruleReason: reason,
				signals: Arr.map(signals, (signal) => signal.text),
				stripeFeedback,
				sessions,
				auditLog: audit,
				company,
				billing: billingHistory,
				app,
				telemetry,
				otherOrgs:
					otherOrgs === null || org?.members == null
						? null
						: otherOrgsOf(atMs, otherOrgs, org.members),
			}),
		)
		const report: CancellationReport = {
			subject: {
				orgId,
				orgName: org?.info.name ?? orgId,
				contactEmail: org?.state?.email ?? null,
				expiresAt: job.expiresAt,
				links: orgLinks(orgId, response),
				// The same sessions the model read: this org's, up to the visit it cancelled in.
				sessionsUrl:
					ownOrgId === null
						? null
						: `${Str.replace(/\/+$/, "")(env.MAPLE_APP_BASE_URL)}/replays?${new URLSearchParams({
								groupId: orgId,
								startTime: formatWarehouseDateTime(
									Num.subtract(atMs, Num.multiply(WINDOW_DAYS, DAY_MS)),
								),
								endTime: formatWarehouseDateTime(Num.sum(atMs, EVIDENCE_GRACE_MS)),
							})}`,
				integrations,
				otherOrgs,
			},
			snapshot,
			reason,
			signals,
			modelRead,
			stripeFeedback,
			unreadEvidence: Arr.map(
				Arr.filter(
					Rec.toEntries({
						sessions,
						"audit log": audit,
						Stripe: stripeFeedback,
						company,
						"billing history": billingHistory,
						"app state": app,
						"telemetry detail": telemetry,
					}),
					([, source]) => source === null,
				),
				([name]) => name,
			),
		}

		return {
			report,
			unreadSources: Arr.join(
				Arr.map(
					Arr.filter(
						Rec.toEntries({
							org,
							ingest,
							visits,
							adoption,
							billing,
							sessions,
							auditLog: audit,
							stripeFeedback,
							company,
							billingHistory,
							app,
							telemetry,
							otherOrgs,
						}),
						([, section]) => section === null,
					),
					([name]) => name,
				),
				",",
			),
		}
	})
})
