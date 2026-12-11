import { Array as Arr, Option } from "effect"
import { describe, expect, it } from "vitest"
import { sourceRecipes, sourceSnippets } from "./snippets"

describe("sourceSnippets", () => {
	it("gives the browser SDK snippet the service name init() requires, slugged from the source", () => {
		const [browser] = sourceSnippets("browser", "maple_pk_test", "Marketing Site")
		expect(browser?.code).toContain('serviceName: "marketing-site"')
		expect(browser?.code).toContain('ingestKey: "maple_pk_test"')
	})

	it("gives a Python source everything to start sending: env over HTTP, the install, then the run", () => {
		const snippets = sourceSnippets("python", "maple_src_test", "Billing API")
		expect(Arr.map(snippets, (snippet) => snippet.id)).toEqual(["env", "install", "sdk"])
		const [env, install, run] = snippets
		expect(env?.code).toContain('OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"')
		expect(env?.code).toContain('OTEL_SERVICE_NAME="billing-api"')
		expect(install?.code).toContain("opentelemetry-distro")
		expect(run?.code).toContain("opentelemetry-instrument")
	})

	it("names an environment and a version in every env block", () => {
		for (const platform of ["opentelemetry", "python", "nodejs", "java"] as const) {
			const [env] = sourceSnippets(platform, "maple_src_test", "Billing API")
			expect(env?.code).toContain(
				'export OTEL_RESOURCE_ATTRIBUTES="deployment.environment.name=production,service.version=1.0.0"',
			)
		}
		const [browser] = sourceSnippets("browser", "maple_pk_test", "Marketing Site")
		expect(browser?.code).toContain('environment: "production"')
	})

	it("gives an OpenTelemetry source a whole Collector config that reads the key from the environment", () => {
		const snippets = sourceSnippets("opentelemetry", "maple_src_test", "Edge Collector")
		expect(Arr.map(snippets, (snippet) => snippet.id)).toEqual(["env", "collector", "collector-run"])
		const [, config, run] = snippets
		const code = config?.code ?? ""
		for (const section of ["receivers:", "processors:", "exporters:", "service:"])
			expect(code).toContain(`\n${section}\n`)
		// Each signal has a pipeline from the OTLP receiver to Maple.
		for (const signal of ["traces", "metrics", "logs"])
			expect(code).toContain(
				`    ${signal}:\n      receivers: [otlp]\n      processors: [memory_limiter, batch]\n      exporters: [otlphttp/maple]`,
			)
		expect(code).toContain("x-maple-ingest-key: ${env:MAPLE_INGEST_KEY}")
		expect(code).not.toContain("maple_src_test")
		// The receiver listens on loopback only.
		expect(code).toContain("endpoint: localhost:4317")
		expect(code).toContain("endpoint: localhost:4318")
		expect(code).not.toContain("0.0.0.0")
		// An app behind the Collector is told to export to it, not to the Environment tab's endpoint.
		expect(code).toContain("#   OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318")
		expect(snippets[0]?.code).not.toContain("localhost")
		expect(run?.code).toBe("MAPLE_INGEST_KEY=maple_src_test otelcol-contrib --config config.yaml")
	})

	it("installs a Kubernetes source with Helm, Alchemy or Terraform, keeping the key out of the files", () => {
		const recipes = sourceRecipes("kubernetes") ?? []
		expect(Arr.map(recipes, (recipe) => recipe.tool)).toEqual(["helm", "alchemy", "terraform"])
		const steps = Arr.flatMap(recipes, (recipe) => recipe.steps)
		const textOf = (id: string): string =>
			Option.match(
				Arr.findFirst(steps, (step) => step.id === id),
				{
					onNone: () => "",
					onSome: (step) => (step._tag === "File" ? step.text : step.build("maple_src_test")),
				},
			)
		expect(textOf("alchemy")).not.toContain("maple_src_test")
		expect(textOf("terraform")).not.toContain("maple_src_test")
		expect(textOf("alchemy")).toContain('chart: "oci://ghcr.io/mapletechlabs/charts/maple-k8s-infra"')
		expect(textOf("terraform")).toContain('resource "helm_release" "maple_k8s_infra"')
		expect(textOf("alchemy-deploy")).toContain(
			"MAPLE_INGEST_KEY=maple_src_test bunx alchemy deploy maple.ts --stage maple",
		)
		expect(textOf("terraform-apply")).toContain(
			"terraform init && TF_VAR_maple_ingest_key=maple_src_test terraform apply",
		)
		expect(sourceSnippets("kubernetes", "maple_src_test", "Cluster")).toEqual([])
		// A destroy reads the context back from the stack or the tfvars file, not the shell's current one.
		expect(textOf("alchemy")).toContain("Kubernetes.KubeConfig({ path: kubeconfig, context })")
		expect(textOf("alchemy-deploy")).toContain('export KUBE_CONTEXT="$(kubectl config current-context)"')
		expect(textOf("terraform")).toContain("config_context = var.kube_context")
		// A rerun after switching context keeps the first apply's cluster.
		expect(textOf("terraform-apply")).toContain("test -f maple.auto.tfvars ||")
		// A failed context lookup writes nothing, so the next run asks again rather than pinning "".
		expect(textOf("terraform-apply")).toContain('context="$(kubectl config current-context)" &&')
		// Read inside the program, which a destroy skips: a fresh shell can still destroy.
		expect(textOf("alchemy")).toContain('yield* Config.NonEmptyString("KUBE_CONTEXT")')
		expect(textOf("alchemy")).toContain(
			'Config.schema(Schema.Redacted(Schema.NonEmptyString), "MAPLE_INGEST_KEY")',
		)
		// Tracking the namespace would make a destroy delete everything else in it.
		expect(textOf("alchemy")).not.toContain("createNamespace")
		expect(textOf("alchemy-deploy")).toContain("create namespace maple")
	})
})
