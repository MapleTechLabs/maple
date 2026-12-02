import { Schema, Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { highlightCode } from "@maple/views/lib/highlight"
import { chatFence } from "../investigation-pieces"
import { codeBlock } from "../../page/kit/code-block"
import type * as CopyButton from "@maple/views/ui/copy-button"
import { kitSection } from "./kit-layout"

const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

// Every highlighted surface, one sample per language the app shows: setup snippets, a chat
// fence and a JSON log body.

const SNIPPETS: ReadonlyArray<{ readonly label: string; readonly code: string }> = [
	{
		label: "shell",
		code: `curl -X POST https://ingest.maple.dev/v1/traces \\\n  -H "Authorization: Bearer $MAPLE_INGEST_KEY" \\\n  --data @payload.json # one span\nexport OTEL_SERVICE_NAME=checkout-api`,
	},
	{
		label: "typescript",
		code: `import { Effect } from "effect"\n\n// Export traces to Maple\nconst program = Effect.gen(function* () {\n  const order = yield* fetchOrder(42)\n  return order.total * 1.2\n}).pipe(Effect.withSpan("checkout"))`,
	},
	{
		label: "config.yaml",
		code: `exporters:\n  otlphttp:\n    endpoint: https://ingest.maple.dev # US region\n    headers:\n      authorization: "Bearer \${env:MAPLE_INGEST_KEY}"\n    timeout: 10s`,
	},
	{
		label: "maple-aws.tf",
		code: `resource "aws_iam_role" "maple" {\n  name               = "maple-read-only"\n  max_session_duration = 3600\n  assume_role_policy = data.aws_iam_policy_document.trust.json\n}`,
	},
]

const LOG_BODY = encodePrettyJson({
	level: "error",
	message: "upstream timed out after 3000ms",
	attempt: 3,
	retryable: true,
	cause: null,
	http: { method: "POST", route: "/v1/orders/:id", status: 504 },
})

export const codeSection = <M>(
	h: HtmlBuilder<M>,
	copy: CopyButton.Model,
	toCopyMessage: (message: CopyButton.Message) => M,
): Html =>
	kitSection(h, "Code", [
		h.div(
			[h.Class("grid gap-4 md:grid-cols-2")],
			Arr.map(SNIPPETS, ({ label, code }) =>
				codeBlock(h, { code, language: label, copy, toCopyMessage }),
			),
		),
		chatFence(h),
		h.pre(
			[h.Class("font-mono text-ui leading-relaxed whitespace-pre-wrap break-words")],
			[h.code([h.InnerHTML(highlightCode(LOG_BODY, "json"))], [])],
		),
	])
