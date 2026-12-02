// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
// The shared detail pieces, each state held to the Foldkit baseline (`__parity__/<piece>-<state>.html`).
import type { LinearIntegrationStatus } from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import type { Keyed } from "@maple/views/data/keyed"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Button } from "@maple/views/kit/Button"
import { SkeletonBlock } from "@maple/views/kit/Skeleton"
import { Typography } from "@maple/views/kit/Typography"
import { effectUiHtml } from "@maple/views/parity/render"
import * as AsyncData from "@maple/views/data/async-data"
import type { Html } from "@effect/ui/html"
import { describe, expect, it } from "vitest"
import { catalogEntry } from "../../../../page/integrations/catalog"
import { StatusBadge } from "../../../kit/StatusBadge"
import { INTEGRATIONS_NOW, LINEAR_CONNECTED } from "../fixture-data"
import { statusResultsOf } from "../hub-fixtures"
import { statusesOf } from "../statuses"
import {
	ConnectedIntegrationCard,
	DisconnectButton,
	IntegrationActions,
	IntegrationAlertNotice,
	IntegrationErrorNotice,
	IntegrationStatusCard,
} from "./IntegrationCard"
import { ConnectButton, IntegrationHeader } from "./IntegrationHeader"
import {
	CARD_STATES,
	type CardCase,
	FAILURE,
	HEADER_STATES,
	type HeaderCase,
	STATUS_CARD_STATES,
	type StatusCardCase,
} from "./piece-states"

type H = Html.H<unknown>

const header = (h: H, c: HeaderCase) =>
	IntegrationHeader(
		h,
		{
			entry: catalogEntry(c.integration),
			// The header reads only the slots' data, so the Foldkit page's slots stand in for the queries'.
			statuses: statusesOf(statusResultsOf(c.statuses)),
			nowMs: INTEGRATIONS_NOW,
			timeZone: "UTC",
		},
		{
			connect: ConnectButton(h, {
				integration: c.integration,
				grants: c.grants ?? Policy.allPermissions,
				isStarting: c.isStarting === true,
				onConnect: "Connect",
			}),
			actions:
				c.hasAction === true
					? [Button(h, { size: "sm", variant: "outline" }, ["Sync now"])]
					: undefined,
			statusLine:
				c.hasStatusLine === true
					? Typography(h, { size: "xs", tone: "muted" }).children("Custom line")
					: undefined,
		},
	)

const card = (h: H, c: CardCase) => {
	const isPending = c.dialog === "pending"
	return ConnectedIntegrationCard(h, {
		disconnect:
			c.integration === null
				? null
				: {
						provider: c.integration,
						open: c.dialog !== undefined,
						isPending,
						onClose: "Close",
						onConfirm: "Confirm",
					},
		brand: { icon: "LinearIcon", accent: "var(--chart-1)" },
		title: "Linear",
		titleClassName: c.titleClassName,
		badge: c.hasBadge ? StatusBadge(h, "connected") : null,
		titleWraps: c.titleWraps,
		summary: c.hasSummary ? ["Maple opens one issue per rule."] : null,
		summaryLayout: c.summaryLayout,
		notice:
			c.notice === "alert"
				? IntegrationAlertNotice(h, "Linear rejected Maple's access.")
				: c.notice === "error"
					? IntegrationErrorNotice(h, "Last error: ", "token expired")
					: null,
		body: c.hasBody === true ? [Typography(h, { size: "xs" }).children("Workspace Acme")] : undefined,
		actions: IntegrationActions(h, [DisconnectButton(h, { isPending, onClick: "Disconnect" })]),
		actionsAtEnd: c.actionsAtEnd,
		afterActions:
			c.hasAfterActions === true ? [Typography(h, { size: "xs" }).children("Panel")] : undefined,
		contentGap: c.contentGap,
		table: c.hasTable === true ? Typography(h, { size: "xs" }).children("Table") : undefined,
		footer: c.hasFooter === true ? Typography(h, { size: "xs" }).children("Footer") : undefined,
	})
}

const statusSlot = (c: StatusCardCase): Keyed<LinearIntegrationStatus, LoadFailure> => ({
	key: null,
	data:
		c.answer === "loading"
			? AsyncData.Loading()
			: c.answer === "failed"
				? AsyncData.Failure({ error: FAILURE })
				: c.answer === "ok"
					? AsyncData.Success({ data: LINEAR_CONNECTED })
					: AsyncData.Stale({ data: LINEAR_CONNECTED, error: FAILURE }),
})

const statusCard = (h: H, c: StatusCardCase) =>
	IntegrationStatusCard(h, statusSlot(c), {
		failureTitle: "Couldn't load the Linear integration",
		onRetry: "Retry",
		render: (status) => Typography(h, { size: "xs" }).children(status.workspaceName ?? ""),
		loading: c.customLoading === true ? () => SkeletonBlock(h, { height: "48" }) : undefined,
		stale: c.stale,
	})

describe("integration detail piece parity", () => {
	it.each(HEADER_STATES)("header %s", async (name, c) => {
		await expect(await effectUiHtml((h) => header(h, c))).toMatchFileSnapshot(
			`__parity__/header-${name}.html`,
		)
	})
	it.each(CARD_STATES)("card %s", async (name, c) => {
		await expect(await effectUiHtml((h) => card(h, c))).toMatchFileSnapshot(
			`__parity__/card-${name}.html`,
		)
	})
	it.each(STATUS_CARD_STATES)("status card %s", async (name, c) => {
		await expect(await effectUiHtml((h) => statusCard(h, c))).toMatchFileSnapshot(
			`__parity__/status-${name}.html`,
		)
	})
})
