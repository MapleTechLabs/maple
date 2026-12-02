import { COMPLIANCE_FRAMEWORKS } from "@maple/domain/compliance"
import type { Html, HtmlBuilder } from "foldkit/html"
import { actionBar } from "@maple/views/ui/action-bar"
import { button, linkButton } from "@maple/views/ui/button"
import { heading } from "@maple/views/ui/heading"
import { type IconName, icon } from "@maple/views/ui/icon"
import { dividedList } from "@maple/views/ui/rule"
import { hstack, vstack } from "@maple/views/ui/stack"
import { typography } from "@maple/views/ui/typography"
import { Array as Arr } from "effect"
import { AppRoute, hrefOf } from "../../route"
import { PROVIDERS } from "../kit/providers"
import { optionCard } from "./option-card"
import { Message } from "./quick-start"
import type { QuickStartState, StepId } from "./quick-start-state"
import { STEP_BODY_CLASS, STEP_FOOTER_LAYOUT } from "./step-layout"

// Safesight's last onboarding step: connect the sources findings come from, pick the frameworks to
// track, then the Security hub. Each source opens its own connect flow in a new tab.

type H = HtmlBuilder<Message>

type SourceCard = Readonly<{
	provider: "github" | "aws" | "gcp"
	what: string
}>

const SOURCES: ReadonlyArray<SourceCard> = [
	{
		provider: "github",
		what: "Repositories: code audit, dependencies, secrets and infrastructure as code.",
	},
	{ provider: "aws", what: "Cloud findings from AWS security services, and the CloudTrail audit log." },
	{ provider: "gcp", what: "Security Command Center findings, and the Cloud Audit Logs." },
]

/** The existing connect flow for a provider, under Sources. */
const connectHref = (provider: SourceCard["provider"]): string =>
	hrefOf(AppRoute.SourcesNew({ search: { integration: provider } }))

const sourceRow = (h: H, source: SourceCard): Html => {
	const provider = PROVIDERS[source.provider]
	return hstack(
		h,
		{
			gap: "3",
			align: "center",
			as: "li",
			className: "px-4 py-3.5",
			attributes: [h.Key(source.provider)],
		},
		[
			hstack(
				h,
				{
					align: "center",
					justify: "center",
					as: "span",
					className: "size-9 shrink-0 rounded-md border border-border bg-background",
					attributes: [h.AriaHidden(true)],
				},
				[icon(h, provider.icon, { size: 18 })],
			),
			vstack(h, { gap: "0.5", shrink: true, grow: true }, [
				typography(h, { size: "sm", weight: "medium" }, [provider.name]),
				typography(h, { size: "xs", tone: "muted" }, [source.what]),
			]),
			linkButton(
				h,
				{
					variant: "outline",
					size: "sm",
					className: "shrink-0",
					href: connectHref(source.provider),
					attributes: [
						h.Target("_blank"),
						h.Rel("noopener"),
						h.AriaLabel(`Connect ${provider.name} (opens in a new tab)`),
					],
				},
				["Connect", icon(h, "ExternalLinkIcon")],
			),
		],
	)
}

const FRAMEWORK_ICON: IconName = "ShieldCheckIcon"

const frameworkCard = (
	h: H,
	state: QuickStartState,
	framework: (typeof COMPLIANCE_FRAMEWORKS)[number],
): Html =>
	optionCard(h, {
		type: "checkbox",
		isChecked: state.frameworks.includes(framework.id),
		onChange: Message.ToggledFramework({ framework: framework.id }),
		label: framework.name,
		title: framework.name,
		description: framework.version,
		media: hstack(
			h,
			{
				align: "center",
				justify: "center",
				as: "span",
				className: "size-9 shrink-0 rounded-md border border-border bg-background",
				attributes: [h.AriaHidden(true)],
			},
			[icon(h, FRAMEWORK_ICON, { size: 18 })],
		),
	})

const section = (h: H, title: string, hint: string, child: Html): Html =>
	vstack(h, { gap: "3", as: "section", attributes: [h.AriaLabel(title)] }, [
		vstack(h, { gap: "1" }, [
			typography(h, { size: "sm", weight: "medium" }, [title]),
			typography(h, { size: "xs", tone: "muted" }, [hint]),
		]),
		child,
	])

/** `back`: the plan step, while the org has no plan yet. */
export const sourcesStep = (h: H, state: QuickStartState, back: StepId | null): Html =>
	h.div(
		[h.Class(STEP_BODY_CLASS)],
		[
			vstack(h, { gap: "2.5" }, [
				heading(h, { level: 1, variant: "display" }, ["Connect your sources"]),
				h.p(
					[h.Class("text-title leading-relaxed text-muted-foreground")],
					[
						"Findings start arriving as each source connects. The first repository scan runs as soon as GitHub is in.",
					],
				),
			]),
			section(
				h,
				"Sources",
				"Each opens in a new tab, so this page waits for you.",
				dividedList(
					h,
					{ as: "ul", bordered: true, className: "overflow-hidden rounded-md bg-sidebar" },
					Arr.map(SOURCES, (source) => sourceRow(h, source)),
				),
			),
			section(
				h,
				"Compliance frameworks",
				"Readiness against each one is read from your findings. Pick any you track.",
				h.div(
					[h.Class("grid gap-2 sm:grid-cols-3")],
					Arr.map(COMPLIANCE_FRAMEWORKS, (framework) => frameworkCard(h, state, framework)),
				),
			),
			actionBar(h, {
				label: "Step actions",
				as: "footer",
				className: STEP_FOOTER_LAYOUT,
				leading:
					back === null
						? []
						: [
								button(
									h,
									{
										variant: "ghost",
										attributes: [h.OnClick(Message.ClickedBack({ to: back }))],
									},
									[icon(h, "ArrowLeftIcon"), "Back"],
								),
							],
				actions: [
					button(
						h,
						{ size: "lg", attributes: [h.OnClick(Message.ClickedContinue({ step: "sources" }))] },
						["Go to findings", icon(h, "ArrowRightIcon", { size: 16 })],
					),
				],
			}),
		],
	)
