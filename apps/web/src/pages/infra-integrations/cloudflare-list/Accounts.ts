/**
 * Multi-account Cloudflare (Effect UI), as the Foldkit `view-accounts`: the account picker, one
 * strip cell per account, and the scoped account's health line. They render only with two or more
 * accounts; a single-account org keeps a plain chip.
 */
import type { Html } from "effect/ui/html"
import { countLabel, formatPercentColumn } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Menu } from "@maple/views/kit/Menu"
import { MenuView } from "@maple/views/kit/MenuView"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack } from "@maple/views/kit/Stack"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { timestampTrigger, type TriggerAttributes } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, Array as Arr, Option } from "effect"
import type { AccountTone, CloudflareAccount } from "../model/cloudflare/accounts"
import { heroFieldChipClass } from "../../infra/model/kit/hero-chip"
import { HeroFieldChipParts } from "../../../kit/InfraIntegrationParts"

/** The dated sync's timezone card on a health line; nothing when the line has no time. */
const syncTrigger = (account: CloudflareAccount, timeZone: string): TriggerAttributes =>
	account.health.syncedAt === undefined
		? {}
		: timestampTrigger({ epochMs: account.health.syncedAt, timeZone })

/** The account menu's "All accounts" radio. */
export const ALL_ACCOUNTS = "__all__"
export const MANAGE_ACCOUNTS = "manage-accounts"
const MENU_ID = "cloudflare-account-menu"

const ACCOUNT_TONE = {
	ok: "muted",
	warn: "warning",
	crit: "error",
} as const satisfies Record<AccountTone, string>

export type AccountMenuOptions<M> = Readonly<{
	accounts: ReadonlyArray<CloudflareAccount>
	value: string | undefined
	/** A radio: the account, or `undefined` for every account. */
	onAccount: (accountId: string | undefined) => M
	onManage: M
}>

/** Each account's health rides in its label: the menu's radio entries are text. */
export const AccountMenu = <M>(h: Html.H<M>, options: AccountMenuOptions<M>) => {
	const { accounts, value } = options
	const selected = Arr.findFirst(accounts, (account) => account.accountId === value)
	return Menu(h, {
		key: MENU_ID,
		props: { id: MENU_ID, align: "start" },
		onEmit: (event) =>
			event._tag === "SelectedRadio"
				? options.onAccount(event.value === ALL_ACCOUNTS ? undefined : event.value)
				: event._tag === "SelectedItem" && event.value === MANAGE_ACCOUNTS
					? options.onManage
					: undefined,
		view: (menu) =>
			MenuView(h, menu, {
				entries: [
					{
						_tag: "RadioGroup",
						items: [
							{ value: ALL_ACCOUNTS, label: "All accounts", isChecked: value === undefined },
						],
					},
					{ _tag: "Separator" },
					{
						_tag: "RadioGroup",
						items: Arr.map(accounts, (account) => ({
							value: account.accountId,
							label: `${account.name} · ${countLabel(account.zones.length, "zone")} · ${account.health.message}`,
							isChecked: account.accountId === value,
						})),
					},
					{ _tag: "Separator" },
					{ _tag: "Item", value: MANAGE_ACCOUNTS, label: "Manage accounts" },
				],
				className: "min-w-80",
				toView: ({ trigger, withTrigger }) =>
					h.div.class("contents").children(
						withTrigger(
							trigger(
								Pressable(h, { className: heroFieldChipClass(true) })
									.attr("data-slot", "badge")
									.children(
										...HeroFieldChipParts(h, {
											label: Option.isNone(selected) ? "accounts" : "account",
											value: Option.match(selected, {
												onNone: () => `All ${accounts.length}`,
												onSome: (account) => account.name,
											}),
											isPicker: true,
										}),
									),
							),
						),
					),
			}),
	})
}

/** One cell per account, a scope like the band's cells. */
export const AccountsStrip = <M>(
	h: Html.H<M>,
	accounts: ReadonlyArray<CloudflareAccount>,
	share: ReadonlyMap<string, number>,
	counts: ReadonlyMap<string, { zones: number; workers: number }>,
	onAccount: (accountId: string) => M,
	timeZone: string,
) =>
	h.div.class("flex flex-col overflow-hidden rounded-md border md:flex-row").children(
		...Arr.map(accounts, (account) => {
			const fraction = share.get(account.accountId) ?? 0
			const count = counts.get(account.accountId)
			return Pressable(h, {
				className:
					"flex flex-1 flex-col gap-2 border-b px-4 py-3 text-left last:border-0 hover:bg-surface-sunken active:bg-surface-sunken md:border-b-0 md:border-l md:first:border-l-0",
			})
				.key(account.accountId)
				.on("click", onAccount(account.accountId))
				.children(
					HStack(h, { gap: "2", as: "span" }).children(
						StatusDot(h, { tone: account.health.tone }),
						Typography(h, {
							size: "xs",
							tone: "foreground",
							weight: "medium",
							truncate: true,
						}).children(account.name),
						h.span
							.class("ml-auto text-2xs tabular-nums text-foreground")
							.children(formatPercentColumn(fraction)),
					),
					h.span.class("block h-1 w-full overflow-hidden rounded-full bg-muted").children(
						h.span.class("block h-full rounded-full bg-foreground-subtle").attr(
							"style",
							styleText({
								width: `${Num.ReducerMax.combine(Num.multiply(fraction, 100), fraction > 0 ? 1.5 : 0)}%`,
							}),
						),
					),
					Typography(h, {
						truncate: true,
						mono: true,
						size: "3xs",
						tone: ACCOUNT_TONE[account.health.tone],
					})
						.attrs(syncTrigger(account, timeZone))
						.children(
							account.health.tone === "ok" && count !== undefined
								? `${countLabel(count.zones, "zone")} · ${countLabel(count.workers, "Worker")} · ${account.health.message}`
								: account.health.message,
						),
				)
		}),
	)

/** Scoped to one account, and only when something is wrong. */
export const AccountHealthLine = <M>(h: Html.H<M>, account: CloudflareAccount, timeZone: string) =>
	account.health.tone === "ok"
		? null
		: HStack(h, {
				gap: "2",
				className: cn(
					"rounded-md px-3 py-2 text-xs",
					account.health.tone === "crit" ? "bg-severity-error-a2" : "bg-severity-warn-a2",
				),
			}).children(
				StatusDot(h, { tone: account.health.tone }),
				Typography(h, { tone: "foreground" })
					.attrs(syncTrigger(account, timeZone))
					.children(
						`${account.name}: ${account.health.message}. Its numbers stop at the last sync; the gap is missing data.`,
					),
			)
