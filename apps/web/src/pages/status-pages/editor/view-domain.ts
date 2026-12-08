// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Settings tab's Custom domain section: the hostname, where it stands, the DNS records to add. */
import type { V2StatusPage, V2StatusPageCustomDomain } from "@maple/domain/http/v2"
import {
	isCustomDomainChallengeRecord,
	type StatusPageCustomDomainRecordPurpose,
} from "@maple/domain/status-page"
import { failureMessage } from "@maple/views/data/load-failure"
import { Alert, AlertDescription, AlertTitle } from "@maple/views/kit/Alert"
import { Button } from "@maple/views/kit/Button"
import { ConfirmDialog } from "@maple/views/kit/ConfirmDialog"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { SkeletonList } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import {
	Table,
	TableBody,
	TableCell,
	TableHead,
	TableHeader,
	TableRow,
	WrappingTableCell,
} from "@maple/views/kit/Table"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option } from "effect"
import { GatedControl } from "../../../kit/GatedControl"
import { SettingsSection } from "../../../kit/SettingsSection"
import { TextField } from "../shared/Fields"
import { customDomainDraftIssue, customDomainInput } from "./domain-json"
import { EditorMessage as Msg } from "./messages"
import { canManage, type Ctx, customDomainOf, failureOf, grantsModel } from "./reads"
import type { H } from "./view"

type DomainStatus = NonNullable<V2StatusPageCustomDomain["status"]>

const STATUS_BADGE = {
	pending_dns: { label: "Waiting for DNS", variant: "warn" },
	pending_ssl: { label: "Issuing certificate", variant: "info" },
	active: { label: "Active", variant: "ok" },
	failed: { label: "Needs attention", variant: "crit" },
} as const satisfies Record<DomainStatus, { label: string; variant: "warn" | "info" | "ok" | "crit" }>

const STATUS_NOTE = {
	pending_dns:
		"Add the records below at your DNS provider. Maple checks every minute for the first hour, then every ten minutes.",
	pending_ssl: "DNS is in place. Cloudflare is issuing the certificate, usually within a few minutes.",
	active: "The page is live on this domain, and its feeds link here.",
	failed: "The domain stopped. Fix what is described below, then check again.",
} as const satisfies Record<DomainStatus, string>

/** While the ownership record is still to be found: both records are needed, and for how long. */
const OWNERSHIP_NOTE =
	"Add both records below at your DNS provider: the CNAME points the domain at Maple and the TXT record proves you own it. You can remove the TXT record once the domain is active. Maple checks every minute for the first hour, then every ten minutes."

const statusNote = (domain: V2StatusPageCustomDomain, status: DomainStatus): string =>
	status === "pending_dns" && Arr.some(domain.dns_records, isCustomDomainChallengeRecord)
		? OWNERSHIP_NOTE
		: STATUS_NOTE[status]

const PURPOSE_LABEL = {
	routing: "Points the domain at Maple",
	ownership: "Proves you own it (optional with the CNAME in place)",
	certificate: "Lets the certificate be issued",
} as const satisfies Record<StatusPageCustomDomainRecordPurpose, string>

const purposeLabel = (record: V2StatusPageCustomDomain["dns_records"][number]): string =>
	isCustomDomainChallengeRecord(record)
		? "Proves you own the domain (needed until it is active)"
		: PURPOSE_LABEL[record.purpose]

/** A DNS value and its copy button; each button keeps its own copied state. */
const CopyCell = (h: H, key: string, value: string, label: string) =>
	HStack(h, { gap: "1", align: "center" }).children(
		Typography(h, { size: "xs", mono: true, className: "break-all" }).children(value),
		CopyButton(h, { key, props: { value, label, size: "icon-xs", variant: "ghost" } }),
	)

const RecordsTable = (h: H, domain: V2StatusPageCustomDomain) =>
	Table(h, { variant: "card", size: "sm", ariaLabel: "DNS records to add" }).children(
		TableHeader(h).children(
			TableRow(h).children(TableHead(h, ["Type"]), TableHead(h, ["Name"]), TableHead(h, ["Value"])),
		),
		TableBody(h).children(
			Arr.map(domain.dns_records, (record, index) =>
				TableRow(h).children(
					TableCell(h).children(
						VStack(h, { gap: "1" }).children(
							Typography(h, { size: "xs", mono: true, weight: "medium" }).children(record.type),
							Typography(h, { size: "xs", tone: "muted" }).children(purposeLabel(record)),
						),
					),
					// An ownership record's name and value are long: wrapped, their copy buttons stay in view.
					WrappingTableCell(h).children(
						CopyCell(h, `name-${index}`, record.name, `${record.purpose} ${record.type} name`),
					),
					WrappingTableCell(h).children(
						CopyCell(h, `value-${index}`, record.value, `${record.purpose} ${record.type} value`),
					),
				),
			),
		),
	)

const DomainState = (h: H, c: Ctx, domain: V2StatusPageCustomDomain) => {
	const status = domain.status
	if (domain.hostname === null || status === null) return null
	const look = STATUS_BADGE[status]
	const isBusy = c.model.customDomainAction !== null
	return VStack(h, { gap: "3" }).children(
		HStack(h, { gap: "3", justify: "between", wrap: true }).children(
			HStack(h, { gap: "2", align: "center", wrap: true }).children(
				InlineCode(h).children(domain.hostname),
				Badge(h, { variant: look.variant }).children(look.label),
			),
			HStack(h, { gap: "2" }).children(
				GatedControl(h, grantsModel(c), "status_pages:edit", (isLocked) =>
					Button(
						h,
						{ size: "sm", variant: "destructive-outline", isDisabled: isLocked || isBusy },
						["Remove"],
					).on("click", Msg.ClickedRemoveCustomDomain()),
				),
				GatedControl(h, grantsModel(c), "status_pages:edit", (isLocked) =>
					Button(
						h,
						{
							size: "sm",
							variant: "outline",
							isLoading: c.model.customDomainAction === "check",
							isDisabled: isLocked || isBusy,
						},
						[Icon(h, "ArrowRotateClockwiseIcon"), "Check now"],
					).on("click", Msg.ClickedCheckCustomDomain()),
				),
			),
		),
		Typography(h, { size: "sm", tone: "muted", as: "p" }).children(statusNote(domain, status)),
		domain.last_error !== null &&
			status !== "active" &&
			Alert(h, { variant: status === "failed" ? "crit" : "warn", size: "sm" }).children(
				Icon(h, status === "failed" ? "CircleXmarkIcon" : "CircleInfoIcon"),
				AlertTitle(h).children(status === "failed" ? "What went wrong" : "Last check"),
				AlertDescription(h).children(domain.last_error),
			),
		domain.dns_records.length > 0 && RecordsTable(h, domain),
	)
}

/** An internal page answers nowhere public, so it takes no custom domain. */
const INTERNAL_NOTE = "An internal page has no public address. Make it public or password-protected first."

const HostnameForm = (h: H, c: Ctx, page: V2StatusPage, domain: V2StatusPageCustomDomain) => {
	const issue = customDomainDraftIssue(c)
	const isUnchanged = c.model.customDomainDraft === null || customDomainInput(c) === domain.hostname
	const isInternal = page.visibility === "internal"
	return h.form
		.attr("aria-label", "Custom domain")
		.on("submit", Msg.SubmittedCustomDomain())
		.children(
			TextField(h, {
				id: "status-page-custom-domain",
				label: "Hostname",
				value: customDomainInput(c),
				placeholder: "status.acme.com",
				isMono: true,
				isDisabled: !canManage(c) || isInternal,
				error:
					issue ??
					(c.model.customDomainFailure === null
						? null
						: failureMessage(c.model.customDomainFailure)),
				hint: isInternal
					? INTERNAL_NOTE
					: domain.cname_target === null
						? undefined
						: `A subdomain you control, CNAMEd to ${domain.cname_target}.`,
				onInput: (value) => Msg.ChangedCustomDomain({ value }),
				trailing: GatedControl(h, grantsModel(c), "status_pages:edit", (isLocked) =>
					Button(
						h,
						{
							size: "default",
							type: "submit",
							isLoading: c.model.customDomainAction === "set",
							isDisabled:
								isLocked ||
								isInternal ||
								isUnchanged ||
								issue !== null ||
								c.model.customDomainAction !== null,
						},
						[domain.hostname === null ? "Add domain" : "Change domain"],
					),
				),
			}),
		)
}

export const CustomDomainSection = (h: H, c: Ctx, page: V2StatusPage) =>
	SettingsSection(
		h,
		{
			id: "status-page-settings-custom-domain",
			framed: false,
			anchorId: "custom-domain",
			title: "Custom domain",
			description: [
				"Serve the page on your own domain, like status.acme.com, with a certificate Maple manages.",
			],
		},
		[
			Option.match(customDomainOf(c), {
				onSome: (domain) =>
					domain.available
						? VStack(h, { gap: "5" }).children(
								HostnameForm(h, c, page, domain),
								DomainState(h, c, domain),
							)
						: Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
								"Custom domains are unavailable on this Maple deployment.",
							),
				onNone: () =>
					Option.match(failureOf(c.queries.customDomain), {
						onNone: () => SkeletonList(h, { rows: 2 }),
						onSome: (failure) =>
							ErrorState(h, {
								failure,
								title: "Couldn't load the custom domain",
								variant: "inline",
								onRetry: Msg.ClickedRetryCustomDomain(),
							}),
					}),
			}),
		],
	)

export const RemoveCustomDomainDialog = (h: H, c: Ctx) => {
	const hostname = Option.match(customDomainOf(c), {
		onNone: () => null,
		onSome: (domain) => domain.hostname,
	})
	return ConfirmDialog(h, {
		id: "status-page-remove-custom-domain",
		open: c.model.isRemoveDomainOpen,
		onClose: Msg.RequestedCloseRemoveDomain(),
		title: `Remove ${hostname ?? "the custom domain"}?`,
		description:
			"The page stops answering on it within a minute and stays up at its Maple address. You can add it back later.",
		confirmLabel: "Remove domain",
		isPending: c.model.customDomainAction === "remove",
		onConfirm: Msg.ClickedConfirmRemoveCustomDomain(),
	})
}
