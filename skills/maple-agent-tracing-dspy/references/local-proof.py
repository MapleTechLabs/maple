#!/usr/bin/env python3
"""Offline DSPy -> Maple Local proof for the DSPy agent-tracing guide.

Start Maple Local first:

    maple start --offline --port 4318 --data-dir .maple/data

Then, from the Maple repository root:

    python3 -m venv /tmp/maple-dspy-proof-venv
    . /tmp/maple-dspy-proof-venv/bin/activate
    pip install -U 'dspy>=3.5' 'openinference-instrumentation-dspy>=0.1.45' \
        'openinference-instrumentation>=0.1.66' 'opentelemetry-sdk>=1.45' \
        'opentelemetry-exporter-otlp-proto-http>=1.45'
    python skills/maple-agent-tracing-dspy/references/local-proof.py

The script uses a deterministic local DSPy LM engine. It sends no traffic to a
model provider, so it needs no OpenAI/Anthropic/etc. API key.
"""

from __future__ import annotations

import json
import os
import uuid

RUN_ID = f"dspy-maple-proof-{uuid.uuid4()}"
SESSION_ID = "dspy-maple-proof-session"

os.environ.setdefault("OTEL_SERVICE_NAME", "dspy-maple-proof")
os.environ.setdefault("OTEL_EXPORTER_OTLP_PROTOCOL", "http/protobuf")

import dspy
from dspy import lm15
from dspy.utils.callback import BaseCallback
from openinference.instrumentation import TraceConfig, using_session
from openinference.instrumentation.dspy import DSPyInstrumentor
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor


provider = TracerProvider(
    resource=Resource.create(
        {
            "service.name": "dspy-maple-proof",
            "deployment.environment.name": "dev",
        }
    )
)
provider.add_span_processor(
    BatchSpanProcessor(OTLPSpanExporter(endpoint="http://127.0.0.1:4318/v1/traces"))
)
trace.set_tracer_provider(provider)
DSPyInstrumentor().instrument(
    tracer_provider=provider,
    config=TraceConfig(enable_genai_semconv=True),
)


def message(role: str, text: str) -> str:
    return json.dumps(
        [
            {
                "role": role,
                "parts": [{"type": "text", "content": text}],
            }
        ]
    )


class MapleProofCallback(BaseCallback):
    def __init__(self):
        self._lm_spans = {}

    def on_lm_start(self, call_id, instance, inputs):
        manager = trace.get_tracer(__name__).start_as_current_span("LM.__call__")
        span = manager.__enter__()
        self._lm_spans[call_id] = manager
        request = inputs.get("prompt")
        span.set_attribute("maple.proof.run_id", RUN_ID)
        span.set_attribute("gen_ai.conversation.id", SESSION_ID)
        span.set_attribute("gen_ai.operation.name", "chat")
        span.set_attribute("gen_ai.request.model", instance.model)
        if isinstance(getattr(request, "system", None), str):
            span.set_attribute(
                "gen_ai.system_instructions",
                json.dumps([{"type": "text", "content": request.system}]),
            )
        text = "\n".join(
            part.text
            for msg in request.messages
            for part in msg.parts
            if getattr(part, "type", None) == "text"
        )
        span.set_attribute("gen_ai.input.messages", message("user", text))

    def on_lm_end(self, call_id, outputs, exception=None):
        manager = self._lm_spans.pop(call_id, None)
        span = trace.get_current_span()
        try:
            if outputs is None:
                return
            span.set_attribute("gen_ai.response.model", outputs.model)
            span.set_attribute("gen_ai.response.id", outputs.id or "")
            span.set_attribute("gen_ai.output.messages", message("assistant", outputs.text))
            if outputs.usage.input_tokens is not None:
                span.set_attribute("gen_ai.usage.input_tokens", outputs.usage.input_tokens)
            if outputs.usage.output_tokens is not None:
                span.set_attribute("gen_ai.usage.output_tokens", outputs.usage.output_tokens)
        finally:
            if manager is not None:
                if isinstance(exception, BaseException):
                    manager.__exit__(type(exception), exception, exception.__traceback__)
                else:
                    manager.__exit__(None, None, None)


class DeterministicEngine:
    supports_function_calling = False
    supports_reasoning = False
    supports_response_schema = False
    supported_params = set()

    def complete(self, request: lm15.Request) -> lm15.Response:
        return lm15.Response(
            id="resp_dspy_maple_proof_1",
            model=request.model,
            message=lm15.Message(
                role="assistant",
                parts=(
                    lm15.TextPart(
                        text=(
                            "<plan>There is one favorable outcome out of thirty six.</plan>\n"
                            "<answer>0.0277777778</answer>"
                        )
                    ),
                ),
            ),
            finish_reason="stop",
            usage=lm15.Usage(input_tokens=61, output_tokens=16, total_tokens=77),
        )


lm = dspy.BaseLM(
    "local/deterministic",
    engine=DeterministicEngine(),
    cache=False,
    callbacks=[MapleProofCallback()],
)
dspy.configure(lm=lm)

math = dspy.ChainOfThought("question -> answer: float")
print(f"maple.proof.run_id={RUN_ID}")

with using_session(SESSION_ID):
    with trace.get_tracer(__name__).start_as_current_span("dspy-maple-proof.run") as span:
        span.set_attribute("maple.proof.run_id", RUN_ID)
        span.set_attribute("gen_ai.conversation.id", SESSION_ID)
        print(
            math(
                question=(
                    "Two dice are tossed. "
                    "What is the probability that the sum equals two?"
                )
            )
        )

provider.force_flush()
provider.shutdown()
