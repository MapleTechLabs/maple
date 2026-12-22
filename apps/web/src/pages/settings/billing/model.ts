/** The Billing tab's props, Model, messages and events, and what its view and update derive. */
import { UiSchema } from "effect/ui"
import { OrgId } from "@maple/domain"
import type {
	AiCreditUsageResponse,
	BillingAccount,
	BillingAccountUsageResponse,
	BillingCustomer,
	BillingInvoice,
	BillingProfile,
	BillingUsage,
	CatalogPlan,
	DailySpendResponse,
} from "@maple/domain/http"
import type { V2IngestRuleStats } from "@maple/domain/http/v2"
import * as Policy from "@maple/domain/policy"
import * as Chart from "@maple/views/charts/chart"
import type { ThemeColors } from "@maple/views/charts/theme-colors"
import { type LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Option, Schema } from "effect"
import { AsyncResult } from "effect/reactivity"
import { SpendFeatureId } from "./spend-feature"
import { buildSpendModel, type SpendModel } from "./spend"
import type { OrgChoice, ProfileFailure } from "../../../queries/settings-billing"
import { failureOf as queryFailureOf, latestValueOf as valueOf } from "../../../queries/result"

export { SpendFeatureId }

/** The open cap editor's input, focused as it opens. */
export const CAP_INPUT_ID = "billing-cap-input"
export const USAGE_HEADING_ID = "settings-billing-usage"

export const BillingTabProps = Schema.Struct({
	orgId: Schema.String,
	grants: Schema.Array(Policy.PermissionName),
	/** The session says the viewer is a member; the admin-only notice shows only then. */
	isKnownMember: Schema.Boolean,
	/** Clerk mode: the viewer's other orgs are known, so this org can be billed through one. */
	isClerk: Schema.Boolean,
	nowMs: Schema.Number,
	timeZone: Schema.String,
	/** Opened with `?checkout=complete`: back from Stripe, waiting on the Autumn sync. */
	isReturning: Schema.Boolean,
	/** The plan or add-on that checkout was for; `null` on a link that names none. */
	returningPlanId: Schema.NullOr(Schema.String),
})
export type BillingTabProps = typeof BillingTabProps.Type

export const CheckoutReturn = Schema.Literals(["Idle", "Confirming", "TimedOut"])
export type CheckoutReturn = typeof CheckoutReturn.Type

export const BillingTabModel = Schema.Struct({
	checkoutReturn: CheckoutReturn,
	/** The usage row whose cap editor is open, and what is typed in it. */
	editingCap: Schema.NullOr(SpendFeatureId),
	capDraft: Schema.String,
	isSavingCap: Schema.Boolean,
	isBreakdownOpen: Schema.Boolean,
	isOpeningPortal: Schema.Boolean,
	isCompareOpen: Schema.Boolean,
	/** The plan whose checkout is starting (the button stays busy through the redirect). */
	attaching: Schema.NullOr(Schema.String),
	isDetailsOpen: Schema.Boolean,
	/** Bumped on each "Edit", so the details form mounts afresh from the profile on file. */
	detailsKey: Schema.Number,
	chart: Chart.Model,
	linkOrgId: Schema.NullOr(OrgId),
	isLinkOpen: Schema.Boolean,
	isLinking: Schema.Boolean,
	linkRejection: Schema.NullOr(Schema.String),
	/** The org a confirmed unlink removes: this org itself when it is a member. */
	unlinkOrgId: Schema.NullOr(OrgId),
	isUnlinkOpen: Schema.Boolean,
	isUnlinking: Schema.Boolean,
})
export type BillingTabModel = typeof BillingTabModel.Type

export const BILLING_TAB_ENTRY: BillingTabModel = {
	checkoutReturn: "Idle",
	editingCap: null,
	capDraft: "",
	isSavingCap: false,
	isBreakdownOpen: true,
	isOpeningPortal: false,
	isCompareOpen: false,
	attaching: null,
	isDetailsOpen: false,
	detailsKey: 0,
	chart: Chart.init(),
	linkOrgId: null,
	isLinkOpen: false,
	isLinking: false,
	linkRejection: null,
	unlinkOrgId: null,
	isUnlinkOpen: false,
	isUnlinking: false,
}

const failed = { error: Schema.String }

export const BillingTabMessage = UiSchema.TaggedEnum({
	ClickedRetryCustomer: {},
	ClickedRetryDaily: {},
	ClickedRetryInvoices: {},
	ClickedRetryProfile: {},
	ClickedRetryAccount: {},
	ClickedRetryAccountUsage: {},
	ClickedManageBilling: {},
	OpenedPortal: { url: Schema.String },
	FailedPortal: failed,
	ClickedSetCaps: {},
	ClickedEditCap: { featureId: SpendFeatureId },
	ChangedCap: { value: Schema.String },
	PressedCapKey: { key: Schema.String },
	ClickedCancelCap: {},
	ClickedSaveCap: {},
	SavedCap: { featureId: SpendFeatureId, label: Schema.String },
	FailedSaveCap: { featureId: SpendFeatureId, error: Schema.String },
	ToggledBreakdown: {},
	ClickedCompare: {},
	ClosedCompare: {},
	ClickedSubscribe: { planId: Schema.String },
	AttachedPlan: { planId: Schema.String, paymentUrl: Schema.NullOr(Schema.String) },
	FailedAttach: failed,
	ElapsedPoll: {},
	ElapsedTimeout: {},
	ConfirmedCheckout: {},
	ClickedEditDetails: {},
	ClosedDetails: {},
	GotChartMessage: { message: Chart.Message },
	ChangedLinkOrg: { value: Schema.String },
	ClickedLink: {},
	ClosedLink: {},
	ClickedConfirmLink: {},
	LinkedOrg: { orgName: Schema.String },
	FailedLink: { rejection: Schema.NullOr(Schema.String), error: Schema.String },
	ClickedUnlink: { orgId: OrgId },
	ClosedUnlink: {},
	ClickedConfirmUnlink: {},
	Unlinked: { isSelf: Schema.Boolean },
	FailedUnlink: failed,
})
export type BillingTabMessage = typeof BillingTabMessage.Type

/** A checkout return settled: the page drops `checkout=complete`; a confirmed plan refreshes the app's customer. */
export const BillingTabEvents = UiSchema.TaggedEnum({ SettledCheckout: { isConfirmed: Schema.Boolean } })
export type BillingTabEvents = typeof BillingTabEvents.Type

type Read<A, E = LoadFailure> = AsyncResult.AsyncResult<A, E>

export type BillingQueries = Readonly<{
	customer: Read<BillingCustomer>
	plans: Read<ReadonlyArray<CatalogPlan>>
	usage: Read<BillingUsage>
	daily: Read<DailySpendResponse>
	aiUsage: Read<AiCreditUsageResponse>
	account: Read<BillingAccount>
	invoices: Read<ReadonlyArray<BillingInvoice>>
	profile: Read<BillingProfile, ProfileFailure>
	accountUsage: Read<BillingAccountUsageResponse>
	orgChoices: Read<ReadonlyArray<OrgChoice>>
	ruleStats: Read<V2IngestRuleStats>
	themeColors: Read<ThemeColors, never>
}>

export type BillingCtx = Readonly<{
	model: BillingTabModel
	props: BillingTabProps
	queries: BillingQueries
}>

/** The value a read last answered, kept through a refetch; `null` before (or without) one. */
export { valueOf }

/** Not answered yet: the first read is in flight. */
export const isPending = <A, E>(result: AsyncResult.AsyncResult<A, E>): boolean =>
	AsyncResult.isInitial(result)

/** The read failed and holds no earlier answer. */
export const failureOf = <A>(result: AsyncResult.AsyncResult<A, LoadFailure>): LoadFailure | null =>
	AsyncResult.isFailure(result) && Option.isNone(result.previousSuccess) ? queryFailureOf(result) : null

/** The billing profile read failed (typed or defect) and holds no earlier answer. */
export const profileFailureOf = (result: Read<BillingProfile, ProfileFailure>): ProfileFailure | null =>
	AsyncResult.isFailure(result) && Option.isNone(result.previousSuccess)
		? Option.getOrElse(AsyncResult.error(result), () => ({
				isNotConfigured: false,
				failure: toLoadFailure(result.cause),
			}))
		: null

/** The viewer may change the plan and payment details (`billing:manage`). */
export const canManage = (props: Pick<BillingTabProps, "grants">): boolean =>
	Policy.can(props.grants, "billing:manage")

/**
 * The viewer may read org-wide and billed-member-org warehouse usage (`billing:manage` or
 * full `telemetry:read`; namespace-scoped roles only hold `telemetry:read_scoped`).
 */
export const canViewAccountUsage = (props: Pick<BillingTabProps, "grants">): boolean =>
	Policy.can(props.grants, "billing:manage") || Policy.can(props.grants, "telemetry:read")

/**
 * The reads the account allows: a member org's invoices and details are its billing org's, only a
 * billing org with members reads each org's volume (when the viewer has permission), and only a
 * standalone org's admin in Clerk mode can link it (linking needs admin on both sides).
 */
export const gatedReadsOf = (
	account: BillingAccount | null,
	props: Pick<BillingTabProps, "grants" | "isClerk">,
) => ({
	records: account !== null && account.role !== "member",
	accountUsage:
		account !== null &&
		account.role === "billing_org" &&
		account.members.length > 0 &&
		canViewAccountUsage(props),
	orgChoices: account !== null && account.role === "standalone" && canManage(props) && props.isClerk,
})

/** One spend model feeds every figure, so no two numbers on the tab can disagree. */
export const spendOf = (
	queries: Pick<BillingQueries, "plans" | "usage">,
	customer: BillingCustomer | null,
	nowMs: number,
): SpendModel | null =>
	buildSpendModel({
		customer: customer ?? undefined,
		plans: valueOf(queries.plans) ?? undefined,
		usage: valueOf(queries.usage)?.total,
		nowMs,
	})

/** The org picked to pay for this one: the draft, else the first choice the select shows. */
export const linkTargetOf = (
	model: BillingTabModel,
	queries: Pick<BillingQueries, "orgChoices">,
): OrgChoice | null => {
	const choices = valueOf(queries.orgChoices) ?? []
	return Option.getOrElse(
		Arr.findFirst(choices, (choice) => choice.orgId === model.linkOrgId),
		() => choices[0] ?? null,
	)
}
