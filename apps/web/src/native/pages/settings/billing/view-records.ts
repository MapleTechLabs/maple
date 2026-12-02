// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Billing tab's records: invoices, billing details and the unpaid-invoice notice above the tab. */
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { formatCurrency } from "@maple/domain/format"
import type { BillingInvoice, CatalogPlan } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import { EMPTY_VALUE } from "@maple/ui/lib/format"
import { formatDateInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { Alert, AlertAction, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { LockedControl } from "@maple/views/kit/LockedControl"
import { Panel } from "@maple/views/kit/Panel"
import { Skeleton, SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@maple/views/kit/Table"
import { TextLink, TextLinkButton } from "@maple/views/kit/TextLink"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/ui/typography"
import { Array as Arr, Order, String as Str } from "effect"
import { planDisplayName } from "../../../../page/kit/billing/plans"
import { denialReason } from "../../../../page/kit/session-grants"
import { formatAddressLines } from "../../../../page/settings/billing/billing-profile"
import { GatedControl } from "../../../kit/GatedControl"
import { SettingsSection } from "../../../kit/SettingsSection"
import { MeaningBadge, StatusBadge } from "../../../kit/StatusBadge"
import { DetailsDialog, TaxIdValue } from "./DetailsDialog"
import { type BillingCtx, BillingTabMessage as Msg, canManage, failureOf, valueOf } from "./model"

/** The permission that pays and reads invoices, as the roles editor names it. */
const BILLING_LABEL = Policy.permissions["billing:manage"].label

type H = Html.H<Msg>

/** The compact list's length for admins; the rest live behind "View all" (the portal). */
const RECENT_INVOICES = 4

/** Stripe invoice statuses as badges; an unknown status shows its raw text, inert. */
const InvoiceStatus = (h: H, status: string) => {
	switch (Str.toLowerCase(status)) {
		case "paid":
			return StatusBadge(h, "paid", { size: "sm" })
		case "open":
			return StatusBadge(h, "due", { size: "sm" })
		case "uncollectible":
		case "past_due":
			return StatusBadge(h, "past-due", { size: "sm" })
		case "draft":
			return StatusBadge(h, "draft", { size: "sm" })
		case "void":
			return StatusBadge(h, "void", { size: "sm" })
		default:
			return MeaningBadge(h, "inert", status, { size: "sm" })
	}
}

/** Stripe statuses that still want paying: open, or overdue enough to be marked uncollectible. */
const isUnpaid = (invoice: BillingInvoice) =>
	["open", "past_due", "uncollectible"].includes(Str.toLowerCase(invoice.status))

const hostedUrl = (invoice: BillingInvoice): string | null =>
	invoice.hostedInvoiceUrl === undefined ||
	invoice.hostedInvoiceUrl === null ||
	invoice.hostedInvoiceUrl === ""
		? null
		: invoice.hostedInvoiceUrl

const planLabel = (invoice: BillingInvoice, catalog: ReadonlyArray<CatalogPlan>): string => {
	const ids = invoice.planIds ?? []
	return ids.length === 0
		? EMPTY_VALUE
		: Arr.join(
				Arr.map(ids, (id) => planDisplayName(id, catalog)),
				" + ",
			)
}

const INVOICE_COLUMNS = [
	{ label: "Date", className: "w-32" },
	{ label: "Plan", className: "" },
	{ label: "Status", className: "w-24" },
	{ label: "Amount", className: "w-28 text-right" },
	{ label: "Invoice", className: "w-20 text-right" },
] as const

const InvoiceRow = (
	h: H,
	invoice: BillingInvoice,
	ctx: BillingCtx,
	catalog: ReadonlyArray<CatalogPlan>,
	index: number,
) => {
	const { timeZone, nowMs } = ctx.props
	const date = formatDateInTimezone(invoice.createdAt, { timeZone })
	const url = hostedUrl(invoice)
	const unpaid = isUnpaid(invoice)
	return TableRow(h)
		.key(invoice.stripeId ?? `${invoice.createdAt}:${index}`)
		.children(
			TableCell(h, "w-32 whitespace-nowrap tabular-nums").children(
				Timestamp(h, { value: invoice.createdAt, timeZone, nowMs, label: date }),
			),
			TableCell(h, "max-w-0 truncate text-muted-foreground").children(planLabel(invoice, catalog)),
			TableCell(h, "w-24").children(InvoiceStatus(h, invoice.status)),
			TableCell(h, "w-28 text-right tabular-nums").children(
				formatCurrency(invoice.total, invoice.currency),
			),
			TableCell(h, "w-20 text-right").children(
				url !== null &&
					TextLink(h, { size: "xs", href: url, tone: "primary" })
						.attrs({
							"aria-label": `${unpaid ? "Pay" : "View"} invoice from ${date}`,
							rel: "noopener noreferrer",
							target: "_blank",
						})
						.children(unpaid ? "Pay" : "View"),
			),
		)
}

const InvoicesSkeleton = (h: H) =>
	SkeletonList(h, {
		rows: 3,
		className: "gap-0 divide-y divide-border-subtle",
		renderRow: () =>
			HStack(h, { gap: "4", align: "center", className: "py-2.5" }).children(
				Skeleton(h, { className: "h-3.5 w-24" }),
				Skeleton(h, { className: "h-3.5 w-20 flex-1" }),
				Skeleton(h, { className: "h-4 w-10" }),
				Skeleton(h, { className: "h-3.5 w-14" }),
			),
	})

const InvoicesBody = (h: H, ctx: BillingCtx) => {
	const manages = canManage(ctx.props)
	const failure = failureOf(ctx.queries.invoices)
	if (failure !== null)
		return h.div.class("space-y-2").children(
			ErrorState(h, {
				variant: "row",
				failure,
				title: "Couldn't load invoices",
				onRetry: Msg.ClickedRetryInvoices(),
			}),
			Typography(h, { size: "xs", tone: "muted", as: "p", className: "font-prose" }).children(
				...(manages
					? [
							"You can still view them in the ",
							TextLinkButton(h, { size: "xs", className: "align-baseline underline-offset-4" })
								.on("click", Msg.ClickedManageBilling())
								.children("billing portal"),
							".",
						]
					: [`A role with ${BILLING_LABEL} can view them in the billing portal.`]),
			),
		)
	const loaded = valueOf(ctx.queries.invoices)
	if (loaded === null) return InvoicesSkeleton(h)
	const invoices = [...loaded].sort((a, b) => b.createdAt - a.createdAt)
	// Unpaid invoices always stay in the compact list, however old.
	const visible = manages
		? Arr.filter(invoices, (invoice, index) => index < RECENT_INVOICES || isUnpaid(invoice))
		: invoices
	const catalog = valueOf(ctx.queries.plans) ?? []
	return invoices.length === 0
		? EmptyMessage(h, { dashed: true }).children(
				"Your first invoice appears after your first billing cycle closes",
			)
		: Panel(h).children(
				Table(h).children(
					TableHeader(h).children(
						TableRow(h).children(
							Arr.map(INVOICE_COLUMNS, (column) =>
								TableHead(
									h,
									[column.label],
									cn(
										typographyClass({ size: "2xs", tone: "muted", weight: "medium" }),
										column.className,
									),
								).key(column.label),
							),
						),
					),
					TableBody(h).children(
						Arr.map(visible, (invoice, index) => InvoiceRow(h, invoice, ctx, catalog, index)),
					),
				),
			)
}

/** Admins see the most recent few and "View all" opens the portal; members see every invoice. */
export const InvoicesSection = (h: H, ctx: BillingCtx) => {
	const hasInvoices = (valueOf(ctx.queries.invoices) ?? []).length > 0
	return SettingsSection(
		h,
		{
			id: "settings-billing-invoices",
			title: "Invoices",
			framed: false,
			...(canManage(ctx.props) &&
				hasInvoices && {
					actions: Button(h, { variant: "link", size: "sm" }, [
						"View all",
						Icon(h, "ArrowRightIcon", { className: "size-3.5" }).attr("aria-hidden", "true"),
					]).on("click", Msg.ClickedManageBilling()),
				}),
		},
		[InvoicesBody(h, ctx)],
	)
}

const ROW = "py-2.5 px-4 text-sm"

const Muted = (h: H, text: string) => Typography(h, { tone: "subtle" }).children(text)

const DetailsSkeleton = (h: H) =>
	Panel(h).children(
		Arr.map([0, 1, 2], (index) =>
			HStack(h, { gap: "8", align: "stretch", className: "border-b px-4 py-3 last:border-b-0" })
				.key(String(index))
				.children(Skeleton(h, { className: "h-3.5 w-16" }), Skeleton(h, { className: "h-3.5 w-56" })),
		),
	)

const DetailsBody = (h: H, ctx: BillingCtx) => {
	const failure = failureOf(ctx.queries.profile)
	if (failure !== null)
		return failure.isNotConfigured
			? Panel(h, { padded: true }).children(
					Typography(h, { size: "sm", tone: "muted", as: "p", className: "font-prose" }).children(
						"Billing details aren't set up for this deployment. Company name, address and tax IDs are managed in the billing portal instead.",
					),
				)
			: ErrorState(h, {
					variant: "row",
					failure: failure.failure,
					title: "Couldn't load billing details",
					message: "Your invoices still carry the details already on file.",
					onRetry: Msg.ClickedRetryProfile(),
				})
	const details = valueOf(ctx.queries.profile)
	if (details === null) return DetailsSkeleton(h)
	const address = Arr.join(formatAddressLines(details.address), ", ")
	return Panel(h).children(
		KeyValueList(h, {
			layout: "grid",
			className: "gap-x-8 gap-y-0 divide-y divide-border-subtle text-sm",
		}).children(
			KeyValue(h, { label: "Bill to", className: ROW }, [
				details.name !== undefined && details.name !== null && details.name !== ""
					? details.name
					: Muted(h, "No company name"),
			]),
			KeyValue(h, { label: "Address", className: ROW, wrap: true }, [
				address === "" ? Muted(h, "No billing address") : address,
			]),
			KeyValue(h, { label: "Tax ID", className: ROW, wrap: true }, [
				details.taxIds.length === 0
					? Muted(
							h,
							details.linked ? "None on file" : "Available once your organization has a plan",
						)
					: VStack(h, { gap: "1", as: "span" }).children(
							Arr.map(details.taxIds, (taxId) => TaxIdValue(h, taxId)),
						),
			]),
		),
	)
}

/** Company name, address and tax IDs as they print on the invoice; edited behind "Edit". */
export const DetailsSection = (h: H, ctx: BillingCtx) => {
	const profile = valueOf(ctx.queries.profile)
	return SettingsSection(
		h,
		{
			id: "settings-billing-details",
			title: "Billing details",
			description: ["Printed on every invoice."],
			framed: false,
			...(profile !== null && {
				actions: GatedControl(h, ctx.props, "billing:manage", (isDisabled) => {
					const button = Button(h, { variant: "outline", size: "sm", isDisabled }, ["Edit"])
					return isDisabled ? button : button.on("click", Msg.ClickedEditDetails())
				}),
			}),
		},
		[
			DetailsBody(h, ctx),
			...(profile === null
				? []
				: [
						DetailsDialog(h, {
							key: `billing-details-${ctx.model.detailsKey}`,
							props: { profile, open: ctx.model.isDetailsOpen },
							onEmit: { Closed: () => Msg.ClosedDetails() },
						}),
					]),
		],
	)
}

/** Above everything else on the tab: what is owed and a direct way to pay it on Stripe's invoice page. */
export const UnpaidInvoicesNotice = (h: H, ctx: BillingCtx): ReadonlyArray<View.Content<Msg>> => {
	const timeZone = ctx.props.timeZone
	const unpaid = Arr.sort(
		Arr.filter(valueOf(ctx.queries.invoices) ?? [], isUnpaid),
		Order.mapInput(Order.Number, (invoice: { readonly createdAt: number }) => invoice.createdAt),
	)
	const oldest = unpaid[0]
	if (oldest === undefined) return []
	const overdue = Arr.some(unpaid, (invoice) => Str.toLowerCase(invoice.status) !== "open")
	const currencies = new Set(Arr.map(unpaid, (invoice) => Str.toLowerCase(invoice.currency)))
	const amount =
		currencies.size === 1
			? formatCurrency(
					Arr.reduce(unpaid, 0, (sum, invoice) => sum + invoice.total),
					oldest.currency,
				)
			: null
	const title =
		unpaid.length === 1
			? `You have an unpaid invoice${amount === null ? "" : ` for ${amount}`}`
			: `You have ${unpaid.length} unpaid invoices${amount === null ? "" : ` totalling ${amount}`}`
	const since = Timestamp(h, {
		value: oldest.createdAt,
		timeZone,
		label: formatDateInTimezone(oldest.createdAt, { timeZone }),
	})
	const issued = unpaid.length === 1 ? "Issued " : "The oldest was issued "
	const url = hostedUrl(oldest)
	const manages = canManage(ctx.props)
	const payLabel = unpaid.length === 1 ? "Pay invoice" : "Pay oldest invoice"
	return [
		Alert(h, { variant: overdue ? "crit" : "warn" }).children(
			Icon(h, "CircleWarningIcon"),
			AlertTitle(h).children(title),
			AlertDescription(h).children(
				issued,
				since,
				manages
					? ". Pay it with a card or bank transfer on the invoice page; it updates here once Stripe confirms the payment."
					: `. A role with ${BILLING_LABEL} can pay it from this page.`,
			),
			AlertAction(h).children(
				!manages
					? LockedControl(
							h,
							denialReason("billing:manage"),
							Button(h, { size: "sm", isDisabled: true }, [payLabel]),
						)
					: url === null
						? Button(h, { size: "sm" }, ["Pay in billing portal"]).on(
								"click",
								Msg.ClickedManageBilling(),
							)
						: LinkButton(h, { size: "sm", href: url }, [payLabel]).attrs({
								rel: "noopener noreferrer",
								target: "_blank",
							}),
			),
		),
	]
}
