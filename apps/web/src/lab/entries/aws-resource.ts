// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { Component } from "@effect/ui"
import { Array as Arr, Option } from "effect"
import { defineNativePage } from "../../native/island"
import { awsResourcePageSpec } from "../../native/pages/infra-integrations/aws-resource"
import { AwsResourcePageNoDeps } from "../../native/pages/infra-integrations/aws-resource/AwsResourcePage"
import {
	AWS_RESOURCE_STATES,
	type AwsResourceAnswers,
} from "../../native/pages/infra-integrations/aws-resource/fixture-data"
import { awsResourceIslandLayers } from "../../native/pages/infra-integrations/aws-resource/fixtures"
import { AppRoute } from "../../route"
import { nativeShellLab } from "../native-shell-lab"

// `/lab/aws-resource?item=<state>`: one AWS resource (Effect UI) inside the real shell, over the
// states its parity baselines are drawn from. Reads are answered with fixtures, nothing leaves the tab.

const ITEMS = [
	"loaded",
	"cpu",
	"memory",
	"requests",
	"target5xx",
	"elb5xx",
	"connections",
	"invocations",
	"errors",
	"throttles",
	"duration",
	"visible",
	"sent",
	"loading",
	"charts-loading",
	"not-traced",
	"traced-loading",
	"traced-failed",
	"failed",
	"no-data",
	"unknown-kind",
	"no-region",
	"ec2",
	"load-balancer",
	"load-balancer-no-account",
	"rds",
	"lambda",
	"sqs",
	"custom-range",
] as const

const answersOf = (item: string): AwsResourceAnswers =>
	Option.getOrElse(
		Option.map(
			Arr.findFirst(AWS_RESOURCE_STATES, ([name]) => name === item),
			([, found]) => found,
		),
		(): AwsResourceAnswers => ({}),
	)

export const lab = nativeShellLab("AWS resource", {
	path: "/lab/aws-resource",
	items: ITEMS,
	route: AppRoute.InfraAwsResource({ kind: "ecs", name: "payments-api", search: {} }),
	orgId: "org_acme",
	page: (item) => {
		const answers = answersOf(item)
		return defineNativePage(
			"InfraAwsResource",
			AwsResourcePageNoDeps.pipe(Component.provide(awsResourceIslandLayers(answers))),
			{
				...awsResourcePageSpec,
				props: (_route, envelope) => ({
					kind: answers.kind ?? "ecs",
					name: answers.name ?? "payments-api",
					search: answers.search ?? {},
					...envelope,
				}),
			},
		)
	},
})
