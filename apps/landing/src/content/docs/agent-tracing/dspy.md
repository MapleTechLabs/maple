---
title: "Trace DSPy agents with OpenTelemetry"
description: "Send DSPy programs to Maple as one Agent Session per conversation, with transcript, model and tool calls, tokens and cost."
group: "AI Frameworks"
order: 27
navLabel: "DSPy"
icon: "python"
---

This guide traces DSPy with OpenInference's DSPy instrumentor, adds tokens and tool names with a small DSPy callback, and groups each conversation into one session with `using_session`.

Tested with DSPy 3.5 and `openinference-instrumentation-dspy` 0.1.45 on Python 3.10 or later.

## Quick setup with a coding agent

Copy this prompt into a coding agent that can run shell commands, such as Claude Code, Codex or Cursor. It installs the [maple-agent-tracing-dspy](https://github.com/MapleTechLabs/maple/tree/main/skills/maple-agent-tracing-dspy) skill and follows it.

```text
Set up Maple agent tracing for DSPy in this project.

Install the skill, then follow it:
npx skills add MapleTechLabs/maple/skills --skill maple-agent-tracing-dspy -y

My Maple ingest key is maple_pk_... and my organization is in the US region.
```

Use the **Public key** (`maple_pk_…`) from **Settings → Ingestion**. The agent may write the key into your source code, and a public key can only send telemetry, so it is safe to commit. If your organization is in the EU region, change `US` to `EU` in the prompt.

## Install and point the exporter at Maple

```bash
pip install "dspy>=3.5" "openinference-instrumentation-dspy>=0.1.45" \
  "openinference-instrumentation>=0.1.66" \
  "opentelemetry-sdk>=1.45" "opentelemetry-exporter-otlp-proto-http>=1.45" \
  "opentelemetry-instrumentation-threading>=0.66b0"
```

```bash
export OTEL_SERVICE_NAME=support-agent
export OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=production
export OTEL_EXPORTER_OTLP_ENDPOINT=https://ingest.maple.dev
export OTEL_EXPORTER_OTLP_HEADERS="Authorization=Bearer%20YOUR_INGEST_KEY"
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
```

EU organizations use `https://ingest.eu.maple.dev`. Set the base URL only; the exporter appends `/v1/traces`.

## Initialize tracing

Add a `tracing.py` and import it at the top of your entry point, before your DSPy modules are defined:

```py
# tracing.py
from openinference.instrumentation import TraceConfig
from openinference.instrumentation.dspy import DSPyInstrumentor
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.instrumentation.threading import ThreadingInstrumentor
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor

provider = TracerProvider()  # reads OTEL_SERVICE_NAME and OTEL_RESOURCE_ATTRIBUTES
provider.add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
trace.set_tracer_provider(provider)

DSPyInstrumentor().instrument(tracer_provider=provider, config=TraceConfig(enable_genai_semconv=True))
ThreadingInstrumentor().instrument()
```

`ThreadingInstrumentor` keeps `dspy.Parallel` and thread pool workers in the caller's session.

If the app already has a `TracerProvider` (from `opentelemetry-instrument`, Logfire or another library), add the OTLP exporter to it and pass it to `instrument()` instead of creating a second one.

## Prove the export locally

Before sending production traffic, run one offline DSPy program into Maple Local. This checks the OTLP endpoint, the DSPy instrumentor and the session id without using a model provider key.

Start Maple Local:

```bash
maple start --offline --background --port 4318 --data-dir .maple/data
```

Install the same dependencies as above in a virtual environment, then run the proof script from the Maple repository root. The proof lives with the DSPy tracing skill so the docs and coding-agent setup use the same sample. It requires DSPy 3.5 or later because it uses DSPy's current `BaseLM` engine API.

```bash
PROOF_OUTPUT=$(mktemp)
python skills/maple-agent-tracing-dspy/references/local-proof.py | tee "$PROOF_OUTPUT"
RUN_ID=$(sed -n 's/^maple.proof.run_id=//p' "$PROOF_OUTPUT")
test -n "$RUN_ID"
```

The script uses a deterministic local DSPy LM engine. It sends no traffic to a model provider, so it needs no OpenAI, Anthropic or other model API key.

Query Maple for this run's spans:

```bash
MAPLE_LOCAL_URL=http://127.0.0.1:4318 maple query --local \
  "select TraceId, SpanName, SpanAttributes['gen_ai.operation.name'] as op, SpanAttributes['gen_ai.response.model'] as model, SpanAttributes['gen_ai.usage.input_tokens'] as input_tokens, SpanAttributes['gen_ai.conversation.id'] as conversation, SpanAttributes['maple.proof.run_id'] as run_id from traces where \$__orgFilter and TraceId in (select TraceId from traces where \$__orgFilter and ServiceName = 'dspy-maple-proof' and SpanAttributes['maple.proof.run_id'] = '$RUN_ID' and \$__timeFilter(Timestamp)) and \$__timeFilter(Timestamp) order by Timestamp desc limit 20" \
  --since 10m --format table
```

You should see one trace with the DSPy module spans, `gen_ai.conversation.id = dspy-maple-proof-session`, and the LM span carrying `gen_ai.operation.name = chat`, model and token attributes. This proof validates the local endpoint, DSPy instrumentor, session id and GenAI fields. The production callback below is separate application code; validate callback edits with your app or a small driver that registers `MapleCallback`.

## Add the Maple callback

The callback adds tokens, cost, tool names and agent spans. Save it as `maple_dspy.py`:

```py
# maple_dspy.py
import json

import dspy
from dspy.utils.callback import BaseCallback
from openinference.instrumentation import TraceConfig
from opentelemetry import trace

_config = TraceConfig()


def _message(role, values):
    text = "\n".join(v for v in values if isinstance(v, str))
    return json.dumps([{"role": role, "parts": [{"type": "text", "content": text}]}]) if text else None


def _usage_value(usage, key):
    if usage is None:
        return None
    if isinstance(usage, dict):
        return usage.get(key)
    return getattr(usage, key, None)


def _usage_any(usage, *keys):
    for key in keys:
        value = _usage_value(usage, key)
        if value is not None:
            return value
    return None


def _find_lm_entry(lm, outputs, start):
    history = getattr(lm, "history", []) or []
    window = history[start:] if start is not None and start < len(history) else history[-16:]
    candidates = list(reversed(window))
    for entry in candidates:
        entry_outputs = entry.get("outputs")
        response = entry.get("response")
        if entry_outputs is outputs or response is outputs:
            return entry
        if isinstance(entry_outputs, (list, tuple)) and any(item is outputs for item in entry_outputs):
            return entry
    output_id = getattr(outputs, "id", None)
    if output_id:
        for entry in candidates:
            if output_id == getattr(entry.get("response"), "id", None):
                return entry
    return None


class MapleCallback(BaseCallback):
    def __init__(self):
        self._agents = set()
        self._lms = {}

    def on_module_start(self, call_id, instance, inputs):
        if type(instance).__module__.startswith("dspy."):
            return  # Predict, ChainOfThought, ReAct: building blocks, not agents
        self._agents.add(call_id)
        span = trace.get_current_span()
        span.set_attribute("gen_ai.operation.name", "invoke_agent")
        span.set_attribute("gen_ai.agent.name", type(instance).__name__)
        user = _message("user", [*inputs.get("args", ()), *inputs.get("kwargs", {}).values()])
        if user and not _config.hide_inputs:
            span.set_attribute("gen_ai.input.messages", user)

    def on_module_end(self, call_id, outputs, exception):
        if call_id not in self._agents:
            return
        self._agents.discard(call_id)
        if isinstance(outputs, dspy.Prediction) and not _config.hide_outputs:
            reply = _message("assistant", [v for k, v in outputs.items() if k != "reasoning"])
            if reply:
                trace.get_current_span().set_attribute("gen_ai.output.messages", reply)

    def on_tool_start(self, call_id, instance, inputs):
        span = trace.get_current_span()
        span.set_attribute("gen_ai.tool.name", instance.name)
        span.set_attribute("gen_ai.tool.description", instance.desc or "")
        if not _config.hide_inputs:
            span.set_attribute("gen_ai.tool.call.arguments", json.dumps(inputs.get("kwargs", {}), default=str))

    def on_lm_start(self, call_id, instance, inputs):
        self._lms[call_id] = (instance, len(getattr(instance, "history", []) or []))

    def on_lm_end(self, call_id, outputs, exception):
        record = self._lms.pop(call_id, None)
        lm, start = record if record else (None, None)
        entry = _find_lm_entry(lm, outputs, start) if lm else None
        response = entry.get("response") if entry else outputs
        if response is None:
            return
        if getattr(response, "cache_hit", False):
            return  # cache hits cost nothing
        usage = (entry or {}).get("usage") or getattr(response, "usage", None)
        prompt_details = _usage_value(usage, "prompt_tokens_details")
        completion_details = _usage_value(usage, "completion_tokens_details")
        attributes = {
            "gen_ai.response.id": getattr(response, "id", None),
            "gen_ai.response.model": (entry or {}).get("response_model") or getattr(response, "model", None),
            "gen_ai.usage.input_tokens": _usage_any(usage, "prompt_tokens", "input_tokens"),
            "gen_ai.usage.output_tokens": _usage_any(usage, "completion_tokens", "output_tokens"),
            "gen_ai.usage.cache_read.input_tokens": _usage_value(prompt_details, "cached_tokens"),
            "gen_ai.usage.reasoning.output_tokens": _usage_value(completion_details, "reasoning_tokens"),
            "gen_ai.usage.cost": (entry or {}).get("cost") or getattr(response, "cost", None),
        }
        trace.get_current_span().set_attributes({k: v for k, v in attributes.items() if v is not None})
```

Register it with the rest of your DSPy configuration:

```py
import tracing  # must come first

import dspy
from maple_dspy import MapleCallback

dspy.configure(lm=dspy.LM("openai/gpt-4o-mini", temperature=0), callbacks=[MapleCallback()])
```

Every `dspy.Module` subclass you write shows up as an agent named after its class, so give worker modules descriptive names like `WeatherWorker`.

## Group a conversation into one session

Each call to your module is its own trace. Wrap every call in `using_session` with the conversation id to group them into one session:

```py
import dspy
from openinference.instrumentation import using_session


class ChatAssistant(dspy.Module):
    def __init__(self):
        super().__init__()
        self.respond = dspy.ReAct(
            "question: str, conversation: dspy.History -> answer: str",
            tools=[get_weather, calculate],
        )

    def forward(self, question, conversation):
        return self.respond(question=question, conversation=conversation)


assistant = ChatAssistant()


def handle_message(conversation_id: str, question: str, turns: list[dict]) -> str:
    with using_session(conversation_id):
        answer = assistant(question=question, conversation=dspy.History(messages=turns)).answer
    turns.append({"question": question, "answer": answer})
    return answer
```

Use the id your app stores the chat under. A new UUID per request gives one session per message, and a constant puts every user in one session.

If you stream with `dspy.streamify`, call it after `dspy.configure(callbacks=[MapleCallback()])`, and put `using_session` around the loop that reads the stream.

To keep prompts and outputs out of your traces, set `OPENINFERENCE_HIDE_INPUTS=true` and `OPENINFERENCE_HIDE_OUTPUTS=true` before `tracing.py` runs. The callback follows both.

## Flush before short-lived processes exit

Serverless handlers, notebooks and processes that get killed need an explicit flush:

```py
from tracing import provider

try:
    handle_message("conv-42", "What's the weather in Berlin?", turns=[])
finally:
    provider.force_flush()  # serverless: before returning; notebooks: after each run
```

## Verify

Set `cache=False` on the LM, then run two or three messages through `handle_message` with one conversation id, including one tool call. In **Agent sessions** you should see one session with framework **DSPy**, one turn per call, and `LM.__call__` model calls with tokens. `finish.__call__` is `dspy.ReAct`'s built-in end-of-loop tool.

## Troubleshooting

- **No spans, or exports fail with 404.** Import `tracing` first. An `endpoint=` passed in code must end in `/v1/traces`; the env variable takes the base URL.
- **No tokens anywhere.** `MapleCallback` isn't registered, a later `dspy.configure(callbacks=[...])` replaced it, or the calls were cache hits.
- **One session per message.** The call runs outside `using_session(...)`, or the id changes per request.
- **Every model call counted twice.** Remove `openinference-instrumentation-litellm` or `-openai`; the callback already records model calls.
- **`TypeError: object of type 'History' has no len()`.** A module attribute is named `history`. Rename it, or pass the `dspy.History` as an input field.

## Next steps

- [Agent Sessions overview](/docs/agent-sessions/overview)
- [LiteLLM](/docs/agent-tracing/litellm) and [OpenRouter](/docs/agent-tracing/openrouter): if your models go through either gateway.
- [All agent tracing guides](/docs/agent-tracing): compare supported frameworks, provider SDKs, and gateways.
