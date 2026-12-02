// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { awsListPageSpec } from "../../native/pages/infra-integrations/aws-list"
import { AwsListPageNoDeps } from "../../native/pages/infra-integrations/aws-list/AwsListPage"
import { AWS_STATES, type AwsAnswers } from "../../native/pages/infra-integrations/aws-list/fixture-data"
import { awsIslandLayers } from "../../native/pages/infra-integrations/aws-list/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/aws?item=<state>`: the AWS list (Effect UI) inside the real shell, over the states its
// parity baselines are drawn from. Reads are answered with fixtures, nothing leaves the tab.

const ITEMS = [
	"loaded",
	"loading",
	"status-loading",
	"fleet-loading",
	"status-failed",
	"fleet-failed",
	"sparks-loading",
	"ec2",
	"load-balancers",
	"rds",
	"lambda",
	"sqs",
	"scope-hot",
	"region",
	"query",
	"query-empty",
	"not-traced",
	"kind-failed",
	"no-connection",
	"unavailable",
	"metrics-off",
	"waiting",
	"waiting-error",
	"unconnected-metrics",
	"custom-range",
] as const

const answersOf = (item: string): AwsAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(AWS_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): AwsAnswers => ({}),
	)

export const lab = nativeShellLab("AWS infrastructure", {
	path: "/lab/aws",
	items: ITEMS,
	route: AppRoute.InfraAws({ search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage(
			"InfraAws",
			AwsListPageNoDeps.pipe(Component.provide(awsIslandLayers(answers))),
			{
				...awsListPageSpec,
				props: (_route, envelope) => ({ search: answers.search ?? {}, ...envelope }),
			},
		)
	},
})
