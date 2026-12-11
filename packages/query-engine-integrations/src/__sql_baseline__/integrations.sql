-- builder:ai-sessions:aiResponseSpansQuery:byResponses
SELECT
          ai_trace_index.ResponseId AS responseId,
          any(ai_trace_index.TraceId) AS traceId,
          any(ai_trace_index.SpanId) AS spanId
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.ResponseId != ''
          AND ai_trace_index.ResponseId IN ('resp_1')
        GROUP BY responseId
        LIMIT 2000
        FORMAT JSON

-- builder:ai-sessions:aiResponseSpansQuery:byTraces
SELECT
          ai_trace_index.ResponseId AS responseId,
          any(ai_trace_index.TraceId) AS traceId,
          any(ai_trace_index.SpanId) AS spanId
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.ResponseId != ''
          AND ai_trace_index.TraceId IN ('7f3a4b5c6d7e8f901234567890abcdef')
        GROUP BY responseId
        LIMIT 2000
        FORMAT JSON

-- builder:ai-sessions:aiSessionDetailsQuery:default
SELECT
          if(index_traces.rawSessionId = '', concat('trace:', session_traces.traceId), index_traces.rawSessionId) AS sessionId,
          sum(session_traces.spanCount) AS spanCount,
          sum(session_traces.errorSpanCount) AS errorSpanCount,
          groupUniqArrayArray(session_traces.serviceNames) AS serviceNames,
          toString(min(session_traces.traceStart)) AS startTime,
          toString(fromUnixTimestamp64Nano(max(session_traces.traceEndNanos))) AS endTime,
          intDiv(max(session_traces.traceEndNanos) - toUnixTimestamp64Nano(min(session_traces.traceStart)), 1000000) AS durationMs
        FROM (SELECT
          traces.TraceId AS traceId,
          count() AS spanCount,
          countIf((traces.SpanAttributes['maple_ai.error'] = '1' OR (traces.SpanAttributes['maple_ai.llm_call'] = '' AND traces.StatusCode = 'Error'))) AS errorSpanCount,
          groupUniqArray(traces.ServiceName) AS serviceNames,
          min(traces.Timestamp) AS traceStart,
          max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) AS traceEndNanos
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-02 09:30:00'
          AND traces.Timestamp <= '2026-01-02 13:30:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN (SELECT
          agent_traces.traceId AS traceId
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-02 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-02 12:30:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS agent_traces
        WHERE if(agent_traces.rawSessionId = '', concat('trace:', agent_traces.traceId), agent_traces.rawSessionId) IN ('wrun_sql_catalog', 'trace:7f3a4b5c6d7e8f901234567890abcdef'))
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-02 09:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-02 13:30:00', 9))
        GROUP BY traceId) AS session_traces
        INNER JOIN (SELECT
          agent_traces.traceId AS traceId,
          agent_traces.rawSessionId AS rawSessionId
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-02 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-02 12:30:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS agent_traces
        WHERE if(agent_traces.rawSessionId = '', concat('trace:', agent_traces.traceId), agent_traces.rawSessionId) IN ('wrun_sql_catalog', 'trace:7f3a4b5c6d7e8f901234567890abcdef')) AS index_traces ON session_traces.traceId = index_traces.traceId
        GROUP BY sessionId
        ORDER BY startTime DESC
        FORMAT JSON

-- builder:ai-sessions:aiSessionDetailsQuery:every-counted-filter
SELECT
          if(index_traces.rawSessionId = '', concat('trace:', session_traces.traceId), index_traces.rawSessionId) AS sessionId,
          sum(session_traces.spanCount) AS spanCount,
          sum(session_traces.errorSpanCount) AS errorSpanCount,
          groupUniqArrayArray(session_traces.serviceNames) AS serviceNames,
          toString(min(session_traces.traceStart)) AS startTime,
          toString(fromUnixTimestamp64Nano(max(session_traces.traceEndNanos))) AS endTime,
          intDiv(max(session_traces.traceEndNanos) - toUnixTimestamp64Nano(min(session_traces.traceStart)), 1000000) AS durationMs
        FROM (SELECT
          traces.TraceId AS traceId,
          count() AS spanCount,
          countIf((traces.SpanAttributes['maple_ai.error'] = '1' OR (traces.SpanAttributes['maple_ai.llm_call'] = '' AND traces.StatusCode = 'Error'))) AS errorSpanCount,
          groupUniqArray(traces.ServiceName) AS serviceNames,
          min(traces.Timestamp) AS traceStart,
          max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) AS traceEndNanos
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-02 09:30:00'
          AND traces.Timestamp <= '2026-01-02 13:30:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN (SELECT
          agent_traces.traceId AS traceId
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-02 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-02 12:30:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
          AND countIf(ai_trace_index.DeploymentEnv IN ('production')) > 0
          AND countIf(ai_trace_index.Model IN ('gpt-5.5')) > 0
          AND countIf(ai_trace_index.AgentName IN ('billing-agent')) > 0
          AND countIf(ai_trace_index.ToolName IN ('send_email')) > 0
          AND countIf((ai_trace_index.SessionId LIKE '%wrun\\_01%' OR ai_trace_index.TraceId LIKE 'wrun\\_01%')) > 0) AS agent_traces
        WHERE if(agent_traces.rawSessionId = '', concat('trace:', agent_traces.traceId), agent_traces.rawSessionId) IN ('wrun_sql_catalog', 'trace:7f3a4b5c6d7e8f901234567890abcdef'))
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-02 09:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-02 13:30:00', 9))
        GROUP BY traceId) AS session_traces
        INNER JOIN (SELECT
          agent_traces.traceId AS traceId,
          agent_traces.rawSessionId AS rawSessionId
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-02 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-02 12:30:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
          AND countIf(ai_trace_index.DeploymentEnv IN ('production')) > 0
          AND countIf(ai_trace_index.Model IN ('gpt-5.5')) > 0
          AND countIf(ai_trace_index.AgentName IN ('billing-agent')) > 0
          AND countIf(ai_trace_index.ToolName IN ('send_email')) > 0
          AND countIf((ai_trace_index.SessionId LIKE '%wrun\\_01%' OR ai_trace_index.TraceId LIKE 'wrun\\_01%')) > 0) AS agent_traces
        WHERE if(agent_traces.rawSessionId = '', concat('trace:', agent_traces.traceId), agent_traces.rawSessionId) IN ('wrun_sql_catalog', 'trace:7f3a4b5c6d7e8f901234567890abcdef')) AS index_traces ON session_traces.traceId = index_traces.traceId
        GROUP BY sessionId
        ORDER BY startTime DESC
        FORMAT JSON

-- builder:ai-sessions:aiSessionDetailsQuery:filtered
SELECT
          if(index_traces.rawSessionId = '', concat('trace:', session_traces.traceId), index_traces.rawSessionId) AS sessionId,
          sum(session_traces.spanCount) AS spanCount,
          sum(session_traces.errorSpanCount) AS errorSpanCount,
          groupUniqArrayArray(session_traces.serviceNames) AS serviceNames,
          toString(min(session_traces.traceStart)) AS startTime,
          toString(fromUnixTimestamp64Nano(max(session_traces.traceEndNanos))) AS endTime,
          intDiv(max(session_traces.traceEndNanos) - toUnixTimestamp64Nano(min(session_traces.traceStart)), 1000000) AS durationMs
        FROM (SELECT
          traces.TraceId AS traceId,
          count() AS spanCount,
          countIf((traces.SpanAttributes['maple_ai.error'] = '1' OR (traces.SpanAttributes['maple_ai.llm_call'] = '' AND traces.StatusCode = 'Error'))) AS errorSpanCount,
          groupUniqArray(traces.ServiceName) AS serviceNames,
          min(traces.Timestamp) AS traceStart,
          max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) AS traceEndNanos
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-02 09:30:00'
          AND traces.Timestamp <= '2026-01-02 13:30:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN (SELECT
          agent_traces.traceId AS traceId
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-02 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-02 12:30:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
          AND countIf(ai_trace_index.VendorId IN ('eve')) > 0
          AND countIf(ai_trace_index.ServiceName IN ('maple-slack-agent')) > 0) AS agent_traces
        WHERE if(agent_traces.rawSessionId = '', concat('trace:', agent_traces.traceId), agent_traces.rawSessionId) IN ('wrun_sql_catalog', 'trace:7f3a4b5c6d7e8f901234567890abcdef'))
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-02 09:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-02 13:30:00', 9))
        GROUP BY traceId) AS session_traces
        INNER JOIN (SELECT
          agent_traces.traceId AS traceId,
          agent_traces.rawSessionId AS rawSessionId
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-02 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-02 12:30:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
          AND countIf(ai_trace_index.VendorId IN ('eve')) > 0
          AND countIf(ai_trace_index.ServiceName IN ('maple-slack-agent')) > 0) AS agent_traces
        WHERE if(agent_traces.rawSessionId = '', concat('trace:', agent_traces.traceId), agent_traces.rawSessionId) IN ('wrun_sql_catalog', 'trace:7f3a4b5c6d7e8f901234567890abcdef')) AS index_traces ON session_traces.traceId = index_traces.traceId
        GROUP BY sessionId
        ORDER BY startTime DESC
        FORMAT JSON

-- builder:ai-sessions:aiSessionDistributionsQuery:default
SELECT
          tupleElement(measured, 1) AS measure,
          sumMap(map(toString(tupleElement(measured, 3)), toUInt64(1))) AS buckets,
          quantile(0.5)(tupleElement(measured, 2)) AS p50,
          quantile(0.95)(tupleElement(measured, 2)) AS p95
        FROM (SELECT
          arrayJoin([tuple('durationMs', durationMs, pow(2, floor(log2(greatest(durationMs / 1000, 1)) * 2) / 2) * 1000), tuple('cost', cost, pow(2, floor(log2(greatest(cost, 0.001)) * 2) / 2)), tuple('totalTokens', totalTokens, pow(2, floor(log2(totalTokens)))), tuple('llmCalls', llmCalls, pow(2, floor(log2(llmCalls)))), tuple('toolCalls', toolCalls, pow(2, floor(log2(toolCalls))))]) AS measured
        FROM (SELECT
          toFloat64(netted_sessions.agentDurationMs) AS durationMs,
          toFloat64(netted_sessions.toolCalls) AS toolCalls,
          toFloat64(arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 2)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, toFloat64(n.2)), arrayFilter(n -> n.1 != '', netted)))))) AS llmCalls,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 3)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.3), arrayFilter(n -> n.1 != '', netted))))) AS totalTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 4)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.4), arrayFilter(n -> n.1 != '', netted))))) AS cost
        FROM (SELECT
          window_sessions.agentDurationMs AS agentDurationMs,
          window_sessions.toolCalls AS toolCalls,
          arrayMap(charged -> arrayMap((r, own, tokenAncestor, costAncestor, parent) -> tuple(r.5, r.6 = 1 AND if((r.3 > 0 OR r.4 > 0), greatest(0., r.3 - own.1) > 0 OR greatest(0., r.4 - own.2) > 0, tokenAncestor.8 = 0 AND costAncestor.8 = 0 AND parent.8 = 0), greatest(0., r.3 - own.1), greatest(0., r.4 - own.2), greatest(0., r.7 - own.3), greatest(0., r.8 - own.4), greatest(0., r.9 - own.5), greatest(0., r.10 - own.6), greatest(0., r.11 - own.7)), reporters, arraySlice(charged, 0 * length(reporters) + 1, length(reporters)), arraySlice(charged, 1 * length(reporters) + 1, length(reporters)), arraySlice(charged, 2 * length(reporters) + 1, length(reporters)), arraySlice(charged, 3 * length(reporters) + 1, length(reporters))), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), arrayMap(claims -> arrayZip(claims.1, arrayZip(claims.2, claims.3, claims.4, claims.5, claims.6, claims.7, claims.8, claims.9)), [arrayReduce('sumMap', arrayMap(r -> [r.12, r.13, r.1], reporters), arrayMap(r -> [r.3, 0., 0.], reporters), arrayMap(r -> [0., r.4, 0.], reporters), arrayMap(r -> [r.7, 0., 0.], reporters), arrayMap(r -> [r.8, 0., 0.], reporters), arrayMap(r -> [r.9, 0., 0.], reporters), arrayMap(r -> [r.10, 0., 0.], reporters), arrayMap(r -> [r.11, 0., 0.], reporters), arrayMap(r -> [0., 0., 1.], reporters))])[1]), arrayMap(k -> (k, 1, (0., 0., 0., 0., 0., 0., 0., 0.)), arrayConcat(tupleElement(reporters, 1), tupleElement(reporters, 12), tupleElement(reporters, 13), tupleElement(reporters, 2))))])[1]])[1] AS netted
        FROM (SELECT
          if(index_traces.rawSessionId = '', concat('trace:', index_traces.traceId), index_traces.rawSessionId) AS sessionId,
          toString(min(index_traces.traceAgentStart)) AS agentStart,
          toString(fromUnixTimestamp64Nano(max(index_traces.traceAgentEndNanos))) AS agentEnd,
          sum(index_traces.toolCalls) AS toolCalls,
          sum(index_traces.errorAgentSpans) AS errorAgentSpans,
          intDiv(max(index_traces.traceAgentEndNanos) - toUnixTimestamp64Nano(min(index_traces.traceAgentStart)), 1000000) AS agentDurationMs,
          argMin(index_traces.vendorId, index_traces.vendorAt) AS vendorId,
          argMin(index_traces.vendorVersion, index_traces.vendorAt) AS vendorVersion,
          count() AS traceCount,
          sum(index_traces.agentSpanCount) AS spanCount,
          groupUniqArrayArray(index_traces.serviceNames) AS serviceNames,
          groupUniqArrayArray(index_traces.models) AS models,
          groupUniqArrayArray(index_traces.agentNames) AS agentNames,
          argMin(index_traces.firstAgentName, index_traces.firstAgentAt) AS firstAgentName,
          sum(arrayCount(f -> f.3 = 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS toolErrors,
          sum(arrayCount(f -> f.3 != 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS turnErrors,
          groupArrayArray(2000)(usageReporters) AS reporters
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS index_traces
        GROUP BY sessionId) AS window_sessions) AS netted_sessions) AS session_measures) AS measured_sessions
        WHERE tupleElement(measured, 2) > 0
        GROUP BY measure
        FORMAT JSON

-- builder:ai-sessions:aiSessionFacetsQuery:default
SELECT
          facet_ranked.name AS name,
          facet_ranked.count AS count,
          facet_ranked.facetType AS facetType
        FROM (SELECT
          facet_counts.name AS name,
          facet_counts.count AS count,
          facet_counts.facetType AS facetType,
          row_number() OVER (PARTITION BY facet_counts.facetType ORDER BY facet_counts.count DESC, facet_counts.name ASC) AS facetRank
        FROM (SELECT
          tupleElement(facet, 2) AS name,
          uniqExact(if(facet_entries.rawSessionId = '', concat('trace:', facet_entries.traceId), facet_entries.rawSessionId)) AS count,
          tupleElement(facet, 1) AS facetType
        FROM (SELECT
          facet_traces.traceId AS traceId,
          facet_traces.rawSessionId AS rawSessionId,
          arrayJoin(arrayConcat(arrayMap(n -> tuple('vendor', toString(n)), vendors), arrayMap(n -> tuple('service', toString(n)), services), arrayMap(n -> tuple('environment', toString(n)), environments), arrayMap(n -> tuple('model', toString(n)), models), arrayMap(n -> tuple('agent', toString(n)), agents), arrayMap(n -> tuple('tool', toString(n)), tools))) AS facet
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          groupUniqArrayIf(20)(ai_trace_index.VendorId, ai_trace_index.VendorId != '') AS vendors,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS services,
          groupUniqArrayIf(20)(ai_trace_index.DeploymentEnv, ai_trace_index.DeploymentEnv != '') AS environments,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agents,
          groupUniqArrayIf(20)(ai_trace_index.ToolName, ai_trace_index.ToolName != '') AS tools
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS facet_traces) AS facet_entries
        GROUP BY facetType, name) AS facet_counts) AS facet_ranked
        WHERE facet_ranked.facetRank <= 50
        ORDER BY facetType ASC, count DESC, name ASC
        FORMAT JSON

-- builder:ai-sessions:aiSessionPageQuery:default
SELECT
          netted_sessions.sessionId AS sessionId,
          netted_sessions.vendorId AS vendorId,
          netted_sessions.vendorVersion AS vendorVersion,
          netted_sessions.agentStart AS agentStart,
          netted_sessions.agentEnd AS agentEnd,
          netted_sessions.traceCount AS traceCount,
          netted_sessions.spanCount AS spanCount,
          netted_sessions.serviceNames AS serviceNames,
          netted_sessions.models AS models,
          netted_sessions.agentNames AS agentNames,
          netted_sessions.firstAgentName AS firstAgentName,
          netted_sessions.toolCalls AS toolCalls,
          netted_sessions.errorAgentSpans AS errorAgentSpans,
          netted_sessions.toolErrors AS toolErrors,
          netted_sessions.turnErrors AS turnErrors,
          netted_sessions.agentDurationMs AS agentDurationMs,
          toFloat64(arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 2)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, toFloat64(n.2)), arrayFilter(n -> n.1 != '', netted)))))) AS llmCalls,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 3)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.3), arrayFilter(n -> n.1 != '', netted))))) AS totalTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 4)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.4), arrayFilter(n -> n.1 != '', netted))))) AS cost,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 5)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.5), arrayFilter(n -> n.1 != '', netted))))) AS inputTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 6)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.6), arrayFilter(n -> n.1 != '', netted))))) AS cacheReadTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 7)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.7), arrayFilter(n -> n.1 != '', netted))))) AS cacheWriteTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 8)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.8), arrayFilter(n -> n.1 != '', netted))))) AS outputTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 9)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.9), arrayFilter(n -> n.1 != '', netted))))) AS reasoningTokens
        FROM (SELECT
          ranked_sessions.sessionId AS sessionId,
          ranked_sessions.vendorId AS vendorId,
          ranked_sessions.vendorVersion AS vendorVersion,
          ranked_sessions.agentStart AS agentStart,
          ranked_sessions.agentEnd AS agentEnd,
          ranked_sessions.traceCount AS traceCount,
          ranked_sessions.spanCount AS spanCount,
          ranked_sessions.serviceNames AS serviceNames,
          ranked_sessions.models AS models,
          ranked_sessions.agentNames AS agentNames,
          ranked_sessions.firstAgentName AS firstAgentName,
          ranked_sessions.toolCalls AS toolCalls,
          ranked_sessions.errorAgentSpans AS errorAgentSpans,
          ranked_sessions.toolErrors AS toolErrors,
          ranked_sessions.turnErrors AS turnErrors,
          ranked_sessions.agentDurationMs AS agentDurationMs,
          arrayMap(charged -> arrayMap((r, own, tokenAncestor, costAncestor, parent) -> tuple(r.5, r.6 = 1 AND if((r.3 > 0 OR r.4 > 0), greatest(0., r.3 - own.1) > 0 OR greatest(0., r.4 - own.2) > 0, tokenAncestor.8 = 0 AND costAncestor.8 = 0 AND parent.8 = 0), greatest(0., r.3 - own.1), greatest(0., r.4 - own.2), greatest(0., r.7 - own.3), greatest(0., r.8 - own.4), greatest(0., r.9 - own.5), greatest(0., r.10 - own.6), greatest(0., r.11 - own.7)), reporters, arraySlice(charged, 0 * length(reporters) + 1, length(reporters)), arraySlice(charged, 1 * length(reporters) + 1, length(reporters)), arraySlice(charged, 2 * length(reporters) + 1, length(reporters)), arraySlice(charged, 3 * length(reporters) + 1, length(reporters))), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), arrayMap(claims -> arrayZip(claims.1, arrayZip(claims.2, claims.3, claims.4, claims.5, claims.6, claims.7, claims.8, claims.9)), [arrayReduce('sumMap', arrayMap(r -> [r.12, r.13, r.1], reporters), arrayMap(r -> [r.3, 0., 0.], reporters), arrayMap(r -> [0., r.4, 0.], reporters), arrayMap(r -> [r.7, 0., 0.], reporters), arrayMap(r -> [r.8, 0., 0.], reporters), arrayMap(r -> [r.9, 0., 0.], reporters), arrayMap(r -> [r.10, 0., 0.], reporters), arrayMap(r -> [r.11, 0., 0.], reporters), arrayMap(r -> [0., 0., 1.], reporters))])[1]), arrayMap(k -> (k, 1, (0., 0., 0., 0., 0., 0., 0., 0.)), arrayConcat(tupleElement(reporters, 1), tupleElement(reporters, 12), tupleElement(reporters, 13), tupleElement(reporters, 2))))])[1]])[1] AS netted
        FROM (SELECT
          if(index_traces.rawSessionId = '', concat('trace:', index_traces.traceId), index_traces.rawSessionId) AS sessionId,
          toString(min(index_traces.traceAgentStart)) AS agentStart,
          toString(fromUnixTimestamp64Nano(max(index_traces.traceAgentEndNanos))) AS agentEnd,
          sum(index_traces.toolCalls) AS toolCalls,
          sum(index_traces.errorAgentSpans) AS errorAgentSpans,
          intDiv(max(index_traces.traceAgentEndNanos) - toUnixTimestamp64Nano(min(index_traces.traceAgentStart)), 1000000) AS agentDurationMs,
          argMin(index_traces.vendorId, index_traces.vendorAt) AS vendorId,
          argMin(index_traces.vendorVersion, index_traces.vendorAt) AS vendorVersion,
          count() AS traceCount,
          sum(index_traces.agentSpanCount) AS spanCount,
          groupUniqArrayArray(index_traces.serviceNames) AS serviceNames,
          groupUniqArrayArray(index_traces.models) AS models,
          groupUniqArrayArray(index_traces.agentNames) AS agentNames,
          argMin(index_traces.firstAgentName, index_traces.firstAgentAt) AS firstAgentName,
          sum(arrayCount(f -> f.3 = 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS toolErrors,
          sum(arrayCount(f -> f.3 != 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS turnErrors,
          groupArrayArray(2000)(usageReporters) AS reporters
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS index_traces
        GROUP BY sessionId
        ORDER BY agentStart DESC, sessionId ASC
        LIMIT 50) AS ranked_sessions) AS netted_sessions
        ORDER BY agentStart DESC, sessionId ASC
        FORMAT JSON

-- builder:ai-sessions:aiSessionPageQuery:every-filter
SELECT
          netted_sessions.sessionId AS sessionId,
          netted_sessions.vendorId AS vendorId,
          netted_sessions.vendorVersion AS vendorVersion,
          netted_sessions.agentStart AS agentStart,
          netted_sessions.agentEnd AS agentEnd,
          netted_sessions.traceCount AS traceCount,
          netted_sessions.spanCount AS spanCount,
          netted_sessions.serviceNames AS serviceNames,
          netted_sessions.models AS models,
          netted_sessions.agentNames AS agentNames,
          netted_sessions.firstAgentName AS firstAgentName,
          netted_sessions.toolCalls AS toolCalls,
          netted_sessions.errorAgentSpans AS errorAgentSpans,
          netted_sessions.toolErrors AS toolErrors,
          netted_sessions.turnErrors AS turnErrors,
          netted_sessions.agentDurationMs AS agentDurationMs,
          toFloat64(arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 2)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, toFloat64(n.2)), arrayFilter(n -> n.1 != '', netted)))))) AS llmCalls,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 3)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.3), arrayFilter(n -> n.1 != '', netted))))) AS totalTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 4)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.4), arrayFilter(n -> n.1 != '', netted))))) AS cost,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 5)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.5), arrayFilter(n -> n.1 != '', netted))))) AS inputTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 6)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.6), arrayFilter(n -> n.1 != '', netted))))) AS cacheReadTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 7)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.7), arrayFilter(n -> n.1 != '', netted))))) AS cacheWriteTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 8)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.8), arrayFilter(n -> n.1 != '', netted))))) AS outputTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 9)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.9), arrayFilter(n -> n.1 != '', netted))))) AS reasoningTokens
        FROM (SELECT
          ranked_sessions.sessionId AS sessionId,
          ranked_sessions.vendorId AS vendorId,
          ranked_sessions.vendorVersion AS vendorVersion,
          ranked_sessions.agentStart AS agentStart,
          ranked_sessions.agentEnd AS agentEnd,
          ranked_sessions.traceCount AS traceCount,
          ranked_sessions.spanCount AS spanCount,
          ranked_sessions.serviceNames AS serviceNames,
          ranked_sessions.models AS models,
          ranked_sessions.agentNames AS agentNames,
          ranked_sessions.firstAgentName AS firstAgentName,
          ranked_sessions.toolCalls AS toolCalls,
          ranked_sessions.errorAgentSpans AS errorAgentSpans,
          ranked_sessions.toolErrors AS toolErrors,
          ranked_sessions.turnErrors AS turnErrors,
          ranked_sessions.agentDurationMs AS agentDurationMs,
          arrayMap(charged -> arrayMap((r, own, tokenAncestor, costAncestor, parent) -> tuple(r.5, r.6 = 1 AND if((r.3 > 0 OR r.4 > 0), greatest(0., r.3 - own.1) > 0 OR greatest(0., r.4 - own.2) > 0, tokenAncestor.8 = 0 AND costAncestor.8 = 0 AND parent.8 = 0), greatest(0., r.3 - own.1), greatest(0., r.4 - own.2), greatest(0., r.7 - own.3), greatest(0., r.8 - own.4), greatest(0., r.9 - own.5), greatest(0., r.10 - own.6), greatest(0., r.11 - own.7)), reporters, arraySlice(charged, 0 * length(reporters) + 1, length(reporters)), arraySlice(charged, 1 * length(reporters) + 1, length(reporters)), arraySlice(charged, 2 * length(reporters) + 1, length(reporters)), arraySlice(charged, 3 * length(reporters) + 1, length(reporters))), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), arrayMap(claims -> arrayZip(claims.1, arrayZip(claims.2, claims.3, claims.4, claims.5, claims.6, claims.7, claims.8, claims.9)), [arrayReduce('sumMap', arrayMap(r -> [r.12, r.13, r.1], reporters), arrayMap(r -> [r.3, 0., 0.], reporters), arrayMap(r -> [0., r.4, 0.], reporters), arrayMap(r -> [r.7, 0., 0.], reporters), arrayMap(r -> [r.8, 0., 0.], reporters), arrayMap(r -> [r.9, 0., 0.], reporters), arrayMap(r -> [r.10, 0., 0.], reporters), arrayMap(r -> [r.11, 0., 0.], reporters), arrayMap(r -> [0., 0., 1.], reporters))])[1]), arrayMap(k -> (k, 1, (0., 0., 0., 0., 0., 0., 0., 0.)), arrayConcat(tupleElement(reporters, 1), tupleElement(reporters, 12), tupleElement(reporters, 13), tupleElement(reporters, 2))))])[1]])[1] AS netted
        FROM (SELECT
          if(index_traces.rawSessionId = '', concat('trace:', index_traces.traceId), index_traces.rawSessionId) AS sessionId,
          toString(min(index_traces.traceAgentStart)) AS agentStart,
          toString(fromUnixTimestamp64Nano(max(index_traces.traceAgentEndNanos))) AS agentEnd,
          sum(index_traces.toolCalls) AS toolCalls,
          sum(index_traces.errorAgentSpans) AS errorAgentSpans,
          intDiv(max(index_traces.traceAgentEndNanos) - toUnixTimestamp64Nano(min(index_traces.traceAgentStart)), 1000000) AS agentDurationMs,
          argMin(index_traces.vendorId, index_traces.vendorAt) AS vendorId,
          argMin(index_traces.vendorVersion, index_traces.vendorAt) AS vendorVersion,
          count() AS traceCount,
          sum(index_traces.agentSpanCount) AS spanCount,
          groupUniqArrayArray(index_traces.serviceNames) AS serviceNames,
          groupUniqArrayArray(index_traces.models) AS models,
          groupUniqArrayArray(index_traces.agentNames) AS agentNames,
          argMin(index_traces.firstAgentName, index_traces.firstAgentAt) AS firstAgentName,
          sum(arrayCount(f -> f.3 = 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS toolErrors,
          sum(arrayCount(f -> f.3 != 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS turnErrors,
          groupArrayArray(2000)(usageReporters) AS reporters
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
          AND countIf(ai_trace_index.VendorId IN ('eve')) > 0
          AND countIf(ai_trace_index.ServiceName IN ('maple-slack-agent')) > 0
          AND countIf(ai_trace_index.DeploymentEnv IN ('production')) > 0
          AND countIf(ai_trace_index.Model IN ('gpt-5.5')) > 0
          AND countIf(ai_trace_index.AgentName IN ('billing-agent')) > 0
          AND countIf(ai_trace_index.ToolName IN ('send_email')) > 0
          AND countIf((ai_trace_index.SessionId LIKE '%wrun\\_01%' OR ai_trace_index.TraceId LIKE 'wrun\\_01%')) > 0) AS index_traces
        GROUP BY sessionId
        HAVING errorAgentSpans > 0
          AND NOT (sessionId LIKE 'trace:%')
          AND agentDurationMs >= 1000
          AND agentDurationMs <= 600000
          AND toolCalls >= 1
          AND toolCalls <= 50) AS ranked_sessions) AS netted_sessions
        WHERE cost >= 0.01
          AND cost <= 5
          AND totalTokens >= 100
          AND totalTokens <= 1000000
          AND llmCalls >= 1
          AND llmCalls <= 50
        ORDER BY cost ASC, agentStart DESC, sessionId ASC
        LIMIT 25
        OFFSET 25
        FORMAT JSON

-- builder:ai-sessions:aiSessionPageQuery:filtered
SELECT
          netted_sessions.sessionId AS sessionId,
          netted_sessions.vendorId AS vendorId,
          netted_sessions.vendorVersion AS vendorVersion,
          netted_sessions.agentStart AS agentStart,
          netted_sessions.agentEnd AS agentEnd,
          netted_sessions.traceCount AS traceCount,
          netted_sessions.spanCount AS spanCount,
          netted_sessions.serviceNames AS serviceNames,
          netted_sessions.models AS models,
          netted_sessions.agentNames AS agentNames,
          netted_sessions.firstAgentName AS firstAgentName,
          netted_sessions.toolCalls AS toolCalls,
          netted_sessions.errorAgentSpans AS errorAgentSpans,
          netted_sessions.toolErrors AS toolErrors,
          netted_sessions.turnErrors AS turnErrors,
          netted_sessions.agentDurationMs AS agentDurationMs,
          toFloat64(arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 2)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, toFloat64(n.2)), arrayFilter(n -> n.1 != '', netted)))))) AS llmCalls,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 3)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.3), arrayFilter(n -> n.1 != '', netted))))) AS totalTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 4)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.4), arrayFilter(n -> n.1 != '', netted))))) AS cost,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 5)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.5), arrayFilter(n -> n.1 != '', netted))))) AS inputTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 6)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.6), arrayFilter(n -> n.1 != '', netted))))) AS cacheReadTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 7)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.7), arrayFilter(n -> n.1 != '', netted))))) AS cacheWriteTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 8)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.8), arrayFilter(n -> n.1 != '', netted))))) AS outputTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 9)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.9), arrayFilter(n -> n.1 != '', netted))))) AS reasoningTokens
        FROM (SELECT
          ranked_sessions.sessionId AS sessionId,
          ranked_sessions.vendorId AS vendorId,
          ranked_sessions.vendorVersion AS vendorVersion,
          ranked_sessions.agentStart AS agentStart,
          ranked_sessions.agentEnd AS agentEnd,
          ranked_sessions.traceCount AS traceCount,
          ranked_sessions.spanCount AS spanCount,
          ranked_sessions.serviceNames AS serviceNames,
          ranked_sessions.models AS models,
          ranked_sessions.agentNames AS agentNames,
          ranked_sessions.firstAgentName AS firstAgentName,
          ranked_sessions.toolCalls AS toolCalls,
          ranked_sessions.errorAgentSpans AS errorAgentSpans,
          ranked_sessions.toolErrors AS toolErrors,
          ranked_sessions.turnErrors AS turnErrors,
          ranked_sessions.agentDurationMs AS agentDurationMs,
          arrayMap(charged -> arrayMap((r, own, tokenAncestor, costAncestor, parent) -> tuple(r.5, r.6 = 1 AND if((r.3 > 0 OR r.4 > 0), greatest(0., r.3 - own.1) > 0 OR greatest(0., r.4 - own.2) > 0, tokenAncestor.8 = 0 AND costAncestor.8 = 0 AND parent.8 = 0), greatest(0., r.3 - own.1), greatest(0., r.4 - own.2), greatest(0., r.7 - own.3), greatest(0., r.8 - own.4), greatest(0., r.9 - own.5), greatest(0., r.10 - own.6), greatest(0., r.11 - own.7)), reporters, arraySlice(charged, 0 * length(reporters) + 1, length(reporters)), arraySlice(charged, 1 * length(reporters) + 1, length(reporters)), arraySlice(charged, 2 * length(reporters) + 1, length(reporters)), arraySlice(charged, 3 * length(reporters) + 1, length(reporters))), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), arrayMap(claims -> arrayZip(claims.1, arrayZip(claims.2, claims.3, claims.4, claims.5, claims.6, claims.7, claims.8, claims.9)), [arrayReduce('sumMap', arrayMap(r -> [r.12, r.13, r.1], reporters), arrayMap(r -> [r.3, 0., 0.], reporters), arrayMap(r -> [0., r.4, 0.], reporters), arrayMap(r -> [r.7, 0., 0.], reporters), arrayMap(r -> [r.8, 0., 0.], reporters), arrayMap(r -> [r.9, 0., 0.], reporters), arrayMap(r -> [r.10, 0., 0.], reporters), arrayMap(r -> [r.11, 0., 0.], reporters), arrayMap(r -> [0., 0., 1.], reporters))])[1]), arrayMap(k -> (k, 1, (0., 0., 0., 0., 0., 0., 0., 0.)), arrayConcat(tupleElement(reporters, 1), tupleElement(reporters, 12), tupleElement(reporters, 13), tupleElement(reporters, 2))))])[1]])[1] AS netted
        FROM (SELECT
          if(index_traces.rawSessionId = '', concat('trace:', index_traces.traceId), index_traces.rawSessionId) AS sessionId,
          toString(min(index_traces.traceAgentStart)) AS agentStart,
          toString(fromUnixTimestamp64Nano(max(index_traces.traceAgentEndNanos))) AS agentEnd,
          sum(index_traces.toolCalls) AS toolCalls,
          sum(index_traces.errorAgentSpans) AS errorAgentSpans,
          intDiv(max(index_traces.traceAgentEndNanos) - toUnixTimestamp64Nano(min(index_traces.traceAgentStart)), 1000000) AS agentDurationMs,
          argMin(index_traces.vendorId, index_traces.vendorAt) AS vendorId,
          argMin(index_traces.vendorVersion, index_traces.vendorAt) AS vendorVersion,
          count() AS traceCount,
          sum(index_traces.agentSpanCount) AS spanCount,
          groupUniqArrayArray(index_traces.serviceNames) AS serviceNames,
          groupUniqArrayArray(index_traces.models) AS models,
          groupUniqArrayArray(index_traces.agentNames) AS agentNames,
          argMin(index_traces.firstAgentName, index_traces.firstAgentAt) AS firstAgentName,
          sum(arrayCount(f -> f.3 = 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS toolErrors,
          sum(arrayCount(f -> f.3 != 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS turnErrors,
          groupArrayArray(2000)(usageReporters) AS reporters
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
          AND countIf(ai_trace_index.VendorId IN ('eve')) > 0
          AND countIf(ai_trace_index.ServiceName IN ('maple-slack-agent')) > 0) AS index_traces
        GROUP BY sessionId
        ORDER BY agentStart DESC, sessionId ASC
        LIMIT 25
        OFFSET 25) AS ranked_sessions) AS netted_sessions
        ORDER BY agentStart DESC, sessionId ASC
        FORMAT JSON

-- builder:ai-sessions:aiSessionPageQuery:ranked
SELECT
          netted_sessions.sessionId AS sessionId,
          netted_sessions.vendorId AS vendorId,
          netted_sessions.vendorVersion AS vendorVersion,
          netted_sessions.agentStart AS agentStart,
          netted_sessions.agentEnd AS agentEnd,
          netted_sessions.traceCount AS traceCount,
          netted_sessions.spanCount AS spanCount,
          netted_sessions.serviceNames AS serviceNames,
          netted_sessions.models AS models,
          netted_sessions.agentNames AS agentNames,
          netted_sessions.firstAgentName AS firstAgentName,
          netted_sessions.toolCalls AS toolCalls,
          netted_sessions.errorAgentSpans AS errorAgentSpans,
          netted_sessions.toolErrors AS toolErrors,
          netted_sessions.turnErrors AS turnErrors,
          netted_sessions.agentDurationMs AS agentDurationMs,
          toFloat64(arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 2)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, toFloat64(n.2)), arrayFilter(n -> n.1 != '', netted)))))) AS llmCalls,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 3)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.3), arrayFilter(n -> n.1 != '', netted))))) AS totalTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 4)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.4), arrayFilter(n -> n.1 != '', netted))))) AS cost,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 5)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.5), arrayFilter(n -> n.1 != '', netted))))) AS inputTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 6)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.6), arrayFilter(n -> n.1 != '', netted))))) AS cacheReadTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 7)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.7), arrayFilter(n -> n.1 != '', netted))))) AS cacheWriteTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 8)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.8), arrayFilter(n -> n.1 != '', netted))))) AS outputTokens,
          arraySum(tupleElement(arrayFilter(n -> n.1 = '', netted), 9)) + arraySum(mapValues(arrayReduce('maxMap', arrayMap(n -> map(n.1, n.9), arrayFilter(n -> n.1 != '', netted))))) AS reasoningTokens
        FROM (SELECT
          ranked_sessions.sessionId AS sessionId,
          ranked_sessions.vendorId AS vendorId,
          ranked_sessions.vendorVersion AS vendorVersion,
          ranked_sessions.agentStart AS agentStart,
          ranked_sessions.agentEnd AS agentEnd,
          ranked_sessions.traceCount AS traceCount,
          ranked_sessions.spanCount AS spanCount,
          ranked_sessions.serviceNames AS serviceNames,
          ranked_sessions.models AS models,
          ranked_sessions.agentNames AS agentNames,
          ranked_sessions.firstAgentName AS firstAgentName,
          ranked_sessions.toolCalls AS toolCalls,
          ranked_sessions.errorAgentSpans AS errorAgentSpans,
          ranked_sessions.toolErrors AS toolErrors,
          ranked_sessions.turnErrors AS turnErrors,
          ranked_sessions.agentDurationMs AS agentDurationMs,
          arrayMap(charged -> arrayMap((r, own, tokenAncestor, costAncestor, parent) -> tuple(r.5, r.6 = 1 AND if((r.3 > 0 OR r.4 > 0), greatest(0., r.3 - own.1) > 0 OR greatest(0., r.4 - own.2) > 0, tokenAncestor.8 = 0 AND costAncestor.8 = 0 AND parent.8 = 0), greatest(0., r.3 - own.1), greatest(0., r.4 - own.2), greatest(0., r.7 - own.3), greatest(0., r.8 - own.4), greatest(0., r.9 - own.5), greatest(0., r.10 - own.6), greatest(0., r.11 - own.7)), reporters, arraySlice(charged, 0 * length(reporters) + 1, length(reporters)), arraySlice(charged, 1 * length(reporters) + 1, length(reporters)), arraySlice(charged, 2 * length(reporters) + 1, length(reporters)), arraySlice(charged, 3 * length(reporters) + 1, length(reporters))), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), arrayMap(claims -> arrayZip(claims.1, arrayZip(claims.2, claims.3, claims.4, claims.5, claims.6, claims.7, claims.8, claims.9)), [arrayReduce('sumMap', arrayMap(r -> [r.12, r.13, r.1], reporters), arrayMap(r -> [r.3, 0., 0.], reporters), arrayMap(r -> [0., r.4, 0.], reporters), arrayMap(r -> [r.7, 0., 0.], reporters), arrayMap(r -> [r.8, 0., 0.], reporters), arrayMap(r -> [r.9, 0., 0.], reporters), arrayMap(r -> [r.10, 0., 0.], reporters), arrayMap(r -> [r.11, 0., 0.], reporters), arrayMap(r -> [0., 0., 1.], reporters))])[1]), arrayMap(k -> (k, 1, (0., 0., 0., 0., 0., 0., 0., 0.)), arrayConcat(tupleElement(reporters, 1), tupleElement(reporters, 12), tupleElement(reporters, 13), tupleElement(reporters, 2))))])[1]])[1] AS netted
        FROM (SELECT
          if(index_traces.rawSessionId = '', concat('trace:', index_traces.traceId), index_traces.rawSessionId) AS sessionId,
          toString(min(index_traces.traceAgentStart)) AS agentStart,
          toString(fromUnixTimestamp64Nano(max(index_traces.traceAgentEndNanos))) AS agentEnd,
          sum(index_traces.toolCalls) AS toolCalls,
          sum(index_traces.errorAgentSpans) AS errorAgentSpans,
          intDiv(max(index_traces.traceAgentEndNanos) - toUnixTimestamp64Nano(min(index_traces.traceAgentStart)), 1000000) AS agentDurationMs,
          argMin(index_traces.vendorId, index_traces.vendorAt) AS vendorId,
          argMin(index_traces.vendorVersion, index_traces.vendorAt) AS vendorVersion,
          count() AS traceCount,
          sum(index_traces.agentSpanCount) AS spanCount,
          groupUniqArrayArray(index_traces.serviceNames) AS serviceNames,
          groupUniqArrayArray(index_traces.models) AS models,
          groupUniqArrayArray(index_traces.agentNames) AS agentNames,
          argMin(index_traces.firstAgentName, index_traces.firstAgentAt) AS firstAgentName,
          sum(arrayCount(f -> f.3 = 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS toolErrors,
          sum(arrayCount(f -> f.3 != 1 AND NOT has(tupleElement(failedSpans, 2), f.1), failedSpans)) AS turnErrors,
          groupArrayArray(2000)(usageReporters) AS reporters
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorId,
          argMin(ai_trace_index.VendorVersion, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorVersion,
          min(tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS vendorAt,
          max(ai_trace_index.Timestamp) AS traceAgentEnd,
          count() AS agentSpanCount,
          groupUniqArrayIf(20)(ai_trace_index.ServiceName, ai_trace_index.ServiceName != '') AS serviceNames,
          groupUniqArrayIf(20)(ai_trace_index.Model, ai_trace_index.Model != '') AS models,
          groupUniqArrayIf(20)(ai_trace_index.AgentName, ai_trace_index.AgentName != '') AS agentNames,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentName,
          min(if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS firstAgentAt,
          groupArrayIf(2000)(tuple(SpanId, ParentSpanId, IsToolCall), IsError = 1) AS failedSpans,
          groupArrayIf(2000)(tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1)), ai_trace_index.Tokens, ai_trace_index.Cost, ai_trace_index.ResponseId, ai_trace_index.IsLlmCall, ai_trace_index.InputTokens, ai_trace_index.CacheReadTokens, ai_trace_index.CacheWriteTokens, ai_trace_index.OutputTokens, ai_trace_index.ReasoningTokens), ((ai_trace_index.Tokens > 0 OR ai_trace_index.Cost > 0) OR ai_trace_index.IsLlmCall = 1)) AS usageSpans,
          groupArrayArray(4000)([tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 0, if(ai_trace_index.Tokens > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 0), tuple(if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)) * 2 + 1, if(ai_trace_index.Cost > 0, if(ai_trace_index.SpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.SpanId), 1)), if(ai_trace_index.ParentSpanId = '', 0, bitShiftRight(cityHash64(ai_trace_index.ParentSpanId), 1))) * 2 + 1)]) AS usageLinks,
          arrayMap(ancestors -> arrayMap((r, t, c) -> tupleConcat(r, (intDiv(t, 2), intDiv(c, 2))), usageSpans, arraySlice(ancestors, 1, length(usageSpans)), arraySlice(ancestors, length(usageSpans) + 1)), [arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayMap(entries -> arrayMap(sorted -> tupleElement(arraySort(f -> f.3, arrayFilter(f -> f.2 = 1, arrayZip(arrayFill((v, first) -> first = 1, tupleElement(tupleElement(sorted, 1), 3), arrayEnumerateUniq(tupleElement(tupleElement(sorted, 1), 1))), tupleElement(tupleElement(sorted, 1), 2), tupleElement(sorted, 2)))), 1), [arraySort(e -> (e.1.1, e.1.2), arrayZip(entries, arrayEnumerate(entries)))])[1], [arrayConcat(arrayMap(t -> (t.1, 0, t.2), usageLinks), arrayMap(k -> (k, 1, toUInt64(0)), arrayConcat(arrayMap(r -> r.2 * 2, usageSpans), arrayMap(r -> r.2 * 2 + 1, usageSpans))))])[1]))])[1]))])[1]))])[1]])[1] AS usageReporters
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-02 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-02 12:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
          AND if(max(ai_trace_index.SessionId) = '', concat('trace:', ai_trace_index.TraceId), max(ai_trace_index.SessionId)) IN ('wrun_sql_catalog', 'trace:7f3a4b5c6d7e8f901234567890abcdef')
          AND countIf(ai_trace_index.VendorId IN ('eve')) > 0) AS index_traces
        GROUP BY sessionId) AS ranked_sessions) AS netted_sessions
        ORDER BY agentDurationMs DESC, agentStart DESC, sessionId ASC
        FORMAT JSON

-- builder:ai-sessions:aiSessionRankQuery:evaluation
SELECT
          ranked_sessions.sessionId AS sessionId,
          ranked_sessions.agentStart AS agentStart,
          ranked_sessions.agentEnd AS agentEnd
        FROM (SELECT
          if(index_traces.rawSessionId = '', concat('trace:', index_traces.traceId), index_traces.rawSessionId) AS sessionId,
          toString(min(index_traces.traceAgentStart)) AS agentStart,
          toString(fromUnixTimestamp64Nano(max(index_traces.traceAgentEndNanos))) AS agentEnd,
          sum(index_traces.toolCalls) AS toolCalls,
          sum(index_traces.errorAgentSpans) AS errorAgentSpans,
          intDiv(max(index_traces.traceAgentEndNanos) - toUnixTimestamp64Nano(min(index_traces.traceAgentStart)), 1000000) AS agentDurationMs
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS index_traces
        GROUP BY sessionId
        HAVING (sessionId IN (SELECT
          scores.sessionId AS sessionId
        FROM (SELECT
          if(((ai_evaluations.Scope = 'session' AND ai_evaluations.SessionId != '') AND ai_evaluations.Identifier != ''), '', concat(ai_evaluations.TraceId, ':', ai_evaluations.SpanId, ':', ai_evaluations.ResponseId)) AS target,
          argMax(ai_evaluations.TraceId, ai_evaluations.Timestamp) AS traceId,
          argMax(ai_evaluations.SpanId, ai_evaluations.Timestamp) AS spanId,
          argMax(ai_evaluations.ResponseId, ai_evaluations.Timestamp) AS responseId,
          ai_evaluations.Name AS name,
          ai_evaluations.Scope AS scope,
          ai_evaluations.SessionId AS sessionId,
          if(ai_evaluations.Identifier = '', toString(cityHash64(ai_evaluations.Timestamp, ai_evaluations.ScoreValue, ai_evaluations.HasScore, ai_evaluations.ScoreLabel, ai_evaluations.ErrorType, ai_evaluations.Explanation)), ai_evaluations.Identifier) AS scoreKey,
          max(ai_evaluations.Timestamp) AS at,
          argMax(ai_evaluations.ScoreValue, ai_evaluations.Timestamp) AS scoreValue,
          argMax(ai_evaluations.HasScore, ai_evaluations.Timestamp) AS hasScore,
          argMax(ai_evaluations.ScoreLabel, ai_evaluations.Timestamp) AS scoreLabel,
          argMax(ai_evaluations.Verdict, ai_evaluations.Timestamp) AS verdict,
          argMax(ai_evaluations.Explanation, ai_evaluations.Timestamp) AS explanation,
          argMax(ai_evaluations.ErrorType, ai_evaluations.Timestamp) AS errorType,
          argMax(ai_evaluations.AnnotatorKind, ai_evaluations.Timestamp) AS annotatorKind,
          argMax(ai_evaluations.Source, ai_evaluations.Timestamp) AS source,
          argMax(ai_evaluations.EvaluatorVersion, ai_evaluations.Timestamp) AS evaluatorVersion,
          argMax(ai_evaluations.JudgeModel, ai_evaluations.Timestamp) AS judgeModel,
          argMax(ai_evaluations.ServiceName, ai_evaluations.Timestamp) AS serviceName,
          argMax(ai_evaluations.DeploymentEnv, ai_evaluations.Timestamp) AS deploymentEnv
        FROM ai_evaluations
        WHERE ai_evaluations.OrgId = 'org_sql_catalog'
          AND ai_evaluations.Timestamp >= '2026-01-01 10:30:00'
          AND ai_evaluations.Timestamp <= '2026-01-03 14:15:00' + INTERVAL 86400 SECOND
          AND ai_evaluations.Name = 'context_window'
          AND (ai_evaluations.Scope = 'session' AND ai_evaluations.SessionId != '')
        GROUP BY target, name, scope, sessionId, scoreKey) AS scores
        WHERE scores.verdict = 'fail') OR sessionId IN (SELECT
          scored_traces.sessionId AS sessionId
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          if(max(ai_trace_index.SessionId) = '', concat('trace:', ai_trace_index.TraceId), max(ai_trace_index.SessionId)) AS sessionId
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.TraceId IN (SELECT
          scores.traceId AS traceId
        FROM (SELECT
          if(((ai_evaluations.Scope = 'session' AND ai_evaluations.SessionId != '') AND ai_evaluations.Identifier != ''), '', concat(ai_evaluations.TraceId, ':', ai_evaluations.SpanId, ':', ai_evaluations.ResponseId)) AS target,
          argMax(ai_evaluations.TraceId, ai_evaluations.Timestamp) AS traceId,
          argMax(ai_evaluations.SpanId, ai_evaluations.Timestamp) AS spanId,
          argMax(ai_evaluations.ResponseId, ai_evaluations.Timestamp) AS responseId,
          ai_evaluations.Name AS name,
          ai_evaluations.Scope AS scope,
          ai_evaluations.SessionId AS sessionId,
          if(ai_evaluations.Identifier = '', toString(cityHash64(ai_evaluations.Timestamp, ai_evaluations.ScoreValue, ai_evaluations.HasScore, ai_evaluations.ScoreLabel, ai_evaluations.ErrorType, ai_evaluations.Explanation)), ai_evaluations.Identifier) AS scoreKey,
          max(ai_evaluations.Timestamp) AS at,
          argMax(ai_evaluations.ScoreValue, ai_evaluations.Timestamp) AS scoreValue,
          argMax(ai_evaluations.HasScore, ai_evaluations.Timestamp) AS hasScore,
          argMax(ai_evaluations.ScoreLabel, ai_evaluations.Timestamp) AS scoreLabel,
          argMax(ai_evaluations.Verdict, ai_evaluations.Timestamp) AS verdict,
          argMax(ai_evaluations.Explanation, ai_evaluations.Timestamp) AS explanation,
          argMax(ai_evaluations.ErrorType, ai_evaluations.Timestamp) AS errorType,
          argMax(ai_evaluations.AnnotatorKind, ai_evaluations.Timestamp) AS annotatorKind,
          argMax(ai_evaluations.Source, ai_evaluations.Timestamp) AS source,
          argMax(ai_evaluations.EvaluatorVersion, ai_evaluations.Timestamp) AS evaluatorVersion,
          argMax(ai_evaluations.JudgeModel, ai_evaluations.Timestamp) AS judgeModel,
          argMax(ai_evaluations.ServiceName, ai_evaluations.Timestamp) AS serviceName,
          argMax(ai_evaluations.DeploymentEnv, ai_evaluations.Timestamp) AS deploymentEnv
        FROM ai_evaluations
        WHERE ai_evaluations.OrgId = 'org_sql_catalog'
          AND ai_evaluations.Timestamp >= '2026-01-01 10:30:00'
          AND ai_evaluations.Timestamp <= '2026-01-03 14:15:00' + INTERVAL 86400 SECOND
          AND ai_evaluations.Name = 'context_window'
          AND ai_evaluations.TraceId != ''
          AND NOT ((ai_evaluations.Scope = 'session' AND ai_evaluations.SessionId != ''))
        GROUP BY target, name, scope, sessionId, scoreKey) AS scores
        WHERE scores.verdict = 'fail')
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS scored_traces))
        ORDER BY agentStart DESC, sessionId ASC
        LIMIT 50) AS ranked_sessions
        FORMAT JSON

-- builder:ai-sessions:aiSessionRankQuery:filtered
SELECT
          ranked_sessions.sessionId AS sessionId,
          ranked_sessions.agentStart AS agentStart,
          ranked_sessions.agentEnd AS agentEnd
        FROM (SELECT
          if(index_traces.rawSessionId = '', concat('trace:', index_traces.traceId), index_traces.rawSessionId) AS sessionId,
          toString(min(index_traces.traceAgentStart)) AS agentStart,
          toString(fromUnixTimestamp64Nano(max(index_traces.traceAgentEndNanos))) AS agentEnd,
          sum(index_traces.toolCalls) AS toolCalls,
          sum(index_traces.errorAgentSpans) AS errorAgentSpans,
          intDiv(max(index_traces.traceAgentEndNanos) - toUnixTimestamp64Nano(min(index_traces.traceAgentStart)), 1000000) AS agentDurationMs
        FROM (SELECT
          ai_trace_index.TraceId AS traceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          min(ai_trace_index.Timestamp) AS traceAgentStart,
          max(toUnixTimestamp64Nano(ai_trace_index.Timestamp) + toInt64(ai_trace_index.Duration)) AS traceAgentEndNanos,
          sum(ai_trace_index.IsToolCall) AS toolCalls,
          sum(ai_trace_index.IsError) AS errorAgentSpans
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
          AND countIf(ai_trace_index.VendorId IN ('eve')) > 0) AS index_traces
        GROUP BY sessionId
        HAVING errorAgentSpans > 0
        ORDER BY agentDurationMs DESC, agentStart DESC, sessionId ASC
        LIMIT 25
        OFFSET 25) AS ranked_sessions
        FORMAT JSON

-- builder:ai-sessions:aiSessionsOfTracesQuery:default
SELECT
          ai_trace_index.TraceId AS traceId,
          if(max(ai_trace_index.SessionId) = '', concat('trace:', ai_trace_index.TraceId), max(ai_trace_index.SessionId)) AS sessionId
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.TraceId IN ('7f3a4b5c6d7e8f901234567890abcdef')
        GROUP BY traceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0
        LIMIT 1
        FORMAT JSON

-- builder:ai-sessions:aiSessionSpansQuery:ai-scope-after-cursor
SELECT
          traces.TraceId AS traceId,
          traces.SpanId AS spanId,
          traces.ParentSpanId AS parentSpanId,
          traces.SpanName AS spanName,
          traces.SpanKind AS spanKind,
          traces.ServiceName AS serviceName,
          traces.Duration / 1000000 AS durationMs,
          traces.StatusCode AS statusCode,
          traces.StatusMessage AS statusMessage,
          toString(traces.Timestamp) AS timestamp,
          mapFilter((k, v) -> (((k IN ('maple_ai.session.id', 'maple_ai.vendor.id', 'maple_ai.vendor.version', 'maple_ai.agent.name', 'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.system', 'gen_ai.request.model', 'gen_ai.request.max_tokens', 'gen_ai.request.choice.count', 'gen_ai.request.temperature', 'gen_ai.request.top_p', 'gen_ai.request.top_k', 'gen_ai.request.stop_sequences', 'gen_ai.request.frequency_penalty', 'gen_ai.request.presence_penalty', 'gen_ai.request.encoding_formats', 'gen_ai.request.seed', 'gen_ai.openai.request.seed', 'gen_ai.request.stream', 'gen_ai.request.reasoning.level', 'gen_ai.request.previous_response.id', 'gen_ai.request.stream_cursor', 'gen_ai.response.id', 'gen_ai.response.model', 'gen_ai.response.finish_reasons', 'gen_ai.response.finish_reason', 'gen_ai.response.status', 'gen_ai.response.time_to_first_chunk', 'gen_ai.output.type', 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.input_tokens.cached', 'gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_write.input_tokens', 'maple_ai.llm_call', 'maple_ai.tool_call', 'maple_ai.error', 'maple_ai.usage.input_tokens', 'maple_ai.usage.cache_read_tokens', 'maple_ai.usage.cache_write_tokens', 'maple_ai.usage.output_tokens', 'maple_ai.usage.reasoning_tokens', 'maple_ai.usage.cost', 'gen_ai.conversation.id', 'gen_ai.conversation.compacted', 'gen_ai.agent.id', 'gen_ai.agent.name', 'gen_ai.agent.description', 'gen_ai.agent.version', 'gen_ai.tool.name', 'gen_ai.tool.call.id', 'gen_ai.tool.description', 'gen_ai.tool.type', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result', 'gen_ai.tool.definitions', 'gen_ai.system_instructions', 'gen_ai.input.messages', 'gen_ai.prompt', 'gen_ai.output.messages', 'gen_ai.completion', 'gen_ai.data_source.id', 'gen_ai.retrieval.query.text', 'gen_ai.retrieval.top_k', 'gen_ai.retrieval.documents', 'gen_ai.memory.store.id', 'gen_ai.memory.record.id', 'gen_ai.memory.record.count', 'gen_ai.memory.query.text', 'gen_ai.memory.records', 'gen_ai.embeddings.dimension.count', 'gen_ai.evaluation.name', 'gen_ai.evaluation.score.value', 'gen_ai.evaluation.score.label', 'gen_ai.evaluation.explanation', 'gen_ai.prompt.name', 'gen_ai.prompt.version', 'gen_ai.workflow.name', 'span.metadata.attempt_index', 'span.metadata.status_code', 'trace.metadata.openrouter.provider_name', 'error.type', 'server.address', 'server.port', 'ai.model.provider', 'ai.model.id', 'ai.response.id', 'ai.response.model', 'ai.response.finishReason', 'gen_ai.client.operation.time_to_first_chunk', 'ai.usage.cachedInputTokens', 'ai.usage.inputTokenDetails.cacheReadTokens', 'ai.usage.inputTokenDetails.cacheWriteTokens', 'ai.telemetry.functionId', 'ai.toolCall.name', 'ai.toolCall.id', 'ai.toolCall.args', 'ai.toolCall.result', 'ai.prompt.tools', 'ai.prompt.messages', 'ai.prompt', 'llm.provider', 'llm.system', 'llm.model_name', 'llm.finish_reason', 'llm.token_count.prompt_details.cache_read', 'tool.name', 'tool.description', 'llm.tools', 'openinference.span.kind', 'tool.parameters', 'input.value', 'output.value', 'eve.turn.id', 'maple_ai.turn.id', 'mcp.method.name') OR k LIKE 'gen_ai.prompt.variable.%') OR k LIKE 'llm.input_messages.%') OR k LIKE 'llm.output_messages.%'), traces.SpanAttributes) AS spanAttributes
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN (SELECT
          traces.TraceId AS TraceId
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.SpanAttributes, 'maple_ai.session.id') AND traces.SpanAttributes['maple_ai.session.id'] != '')
          AND traces.SpanAttributes['maple_ai.session.id'] = 'wrun_sql_catalog')
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-01 10:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-03 14:15:00', 9))
          AND traces.SpanAttributes['maple_ai.vendor.id'] != ''
          AND (traces.Timestamp > '2026-01-01 10:30:00.123456789' OR (traces.Timestamp = '2026-01-01 10:30:00.123456789' AND traces.SpanId > '00000000000007d0'))
        ORDER BY timestamp ASC, spanId ASC
        LIMIT 2000
        FORMAT JSON

-- builder:ai-sessions:aiSessionSpansQuery:default
SELECT
          traces.TraceId AS traceId,
          traces.SpanId AS spanId,
          traces.ParentSpanId AS parentSpanId,
          traces.SpanName AS spanName,
          traces.SpanKind AS spanKind,
          traces.ServiceName AS serviceName,
          traces.Duration / 1000000 AS durationMs,
          traces.StatusCode AS statusCode,
          traces.StatusMessage AS statusMessage,
          toString(traces.Timestamp) AS timestamp,
          mapFilter((k, v) -> (((k IN ('maple_ai.session.id', 'maple_ai.vendor.id', 'maple_ai.vendor.version', 'maple_ai.agent.name', 'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.system', 'gen_ai.request.model', 'gen_ai.request.max_tokens', 'gen_ai.request.choice.count', 'gen_ai.request.temperature', 'gen_ai.request.top_p', 'gen_ai.request.top_k', 'gen_ai.request.stop_sequences', 'gen_ai.request.frequency_penalty', 'gen_ai.request.presence_penalty', 'gen_ai.request.encoding_formats', 'gen_ai.request.seed', 'gen_ai.openai.request.seed', 'gen_ai.request.stream', 'gen_ai.request.reasoning.level', 'gen_ai.request.previous_response.id', 'gen_ai.request.stream_cursor', 'gen_ai.response.id', 'gen_ai.response.model', 'gen_ai.response.finish_reasons', 'gen_ai.response.finish_reason', 'gen_ai.response.status', 'gen_ai.response.time_to_first_chunk', 'gen_ai.output.type', 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.input_tokens.cached', 'gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_write.input_tokens', 'maple_ai.llm_call', 'maple_ai.tool_call', 'maple_ai.error', 'maple_ai.usage.input_tokens', 'maple_ai.usage.cache_read_tokens', 'maple_ai.usage.cache_write_tokens', 'maple_ai.usage.output_tokens', 'maple_ai.usage.reasoning_tokens', 'maple_ai.usage.cost', 'gen_ai.conversation.id', 'gen_ai.conversation.compacted', 'gen_ai.agent.id', 'gen_ai.agent.name', 'gen_ai.agent.description', 'gen_ai.agent.version', 'gen_ai.tool.name', 'gen_ai.tool.call.id', 'gen_ai.tool.description', 'gen_ai.tool.type', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result', 'gen_ai.tool.definitions', 'gen_ai.system_instructions', 'gen_ai.input.messages', 'gen_ai.prompt', 'gen_ai.output.messages', 'gen_ai.completion', 'gen_ai.data_source.id', 'gen_ai.retrieval.query.text', 'gen_ai.retrieval.top_k', 'gen_ai.retrieval.documents', 'gen_ai.memory.store.id', 'gen_ai.memory.record.id', 'gen_ai.memory.record.count', 'gen_ai.memory.query.text', 'gen_ai.memory.records', 'gen_ai.embeddings.dimension.count', 'gen_ai.evaluation.name', 'gen_ai.evaluation.score.value', 'gen_ai.evaluation.score.label', 'gen_ai.evaluation.explanation', 'gen_ai.prompt.name', 'gen_ai.prompt.version', 'gen_ai.workflow.name', 'span.metadata.attempt_index', 'span.metadata.status_code', 'trace.metadata.openrouter.provider_name', 'error.type', 'server.address', 'server.port', 'ai.model.provider', 'ai.model.id', 'ai.response.id', 'ai.response.model', 'ai.response.finishReason', 'gen_ai.client.operation.time_to_first_chunk', 'ai.usage.cachedInputTokens', 'ai.usage.inputTokenDetails.cacheReadTokens', 'ai.usage.inputTokenDetails.cacheWriteTokens', 'ai.telemetry.functionId', 'ai.toolCall.name', 'ai.toolCall.id', 'ai.toolCall.args', 'ai.toolCall.result', 'ai.prompt.tools', 'ai.prompt.messages', 'ai.prompt', 'llm.provider', 'llm.system', 'llm.model_name', 'llm.finish_reason', 'llm.token_count.prompt_details.cache_read', 'tool.name', 'tool.description', 'llm.tools', 'openinference.span.kind', 'tool.parameters', 'input.value', 'output.value', 'eve.turn.id', 'maple_ai.turn.id', 'mcp.method.name') OR k LIKE 'gen_ai.prompt.variable.%') OR k LIKE 'llm.input_messages.%') OR k LIKE 'llm.output_messages.%'), traces.SpanAttributes) AS spanAttributes
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN (SELECT
          traces.TraceId AS TraceId
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.SpanAttributes, 'maple_ai.session.id') AND traces.SpanAttributes['maple_ai.session.id'] != '')
          AND traces.SpanAttributes['maple_ai.session.id'] = 'wrun_sql_catalog')
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-01 10:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-03 14:15:00', 9))
        ORDER BY timestamp ASC, spanId ASC
        LIMIT 2000
        FORMAT JSON

-- builder:ai-sessions:aiSessionSummaryQuery:default
SELECT
          if(coalesce(nullIf(traces.SpanAttributes['maple_ai.turn.id'], ''), nullIf(traces.SpanAttributes['gen_ai.conversation.id'], ''), nullIf(traces.SpanAttributes['eve.turn.id'], ''), '') != '', coalesce(nullIf(traces.SpanAttributes['maple_ai.turn.id'], ''), nullIf(traces.SpanAttributes['gen_ai.conversation.id'], ''), nullIf(traces.SpanAttributes['eve.turn.id'], ''), ''), traces.TraceId) AS turnKey,
          max(coalesce(nullIf(traces.SpanAttributes['maple_ai.turn.id'], ''), nullIf(traces.SpanAttributes['gen_ai.conversation.id'], ''), nullIf(traces.SpanAttributes['eve.turn.id'], ''), '')) AS conversationId,
          groupUniqArray(traces.TraceId) AS traceIds,
          toString(min(traces.Timestamp)) AS startTime,
          fromUnixTimestamp64Nano(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration))) AS endTime,
          intDiv(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) - toUnixTimestamp64Nano(min(traces.Timestamp)), 1000000) AS durationMs,
          count() AS spanCount,
          countIf(traces.SpanAttributes['maple_ai.vendor.id'] != '') AS aiSpanCount,
          countIf(traces.SpanAttributes['maple_ai.llm_call'] = '1') AS llmCalls,
          countIf(traces.SpanAttributes['maple_ai.tool_call'] = '1') AS toolCalls,
          countIf((traces.SpanAttributes['maple_ai.error'] = '1' OR (traces.SpanAttributes['maple_ai.llm_call'] = '' AND traces.StatusCode = 'Error'))) AS errorSpanCount,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.input_tokens']) + toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cache_write_tokens'])), 0) AS inputTokens,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.output_tokens']) + toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.reasoning_tokens'])), 0) AS outputTokens,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cache_read_tokens'])), 0) AS cacheReadTokens,
          countIf(traces.SpanAttributes['maple_ai.usage.cost'] != '') AS costReporters,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cost'])), 0) AS cost,
          groupUniqArrayIf(50)(traces.SpanAttributes['maple_ai.model'], (traces.SpanAttributes['maple_ai.llm_call'] = '1' AND traces.SpanAttributes['maple_ai.model'] != '')) AS models,
          groupUniqArrayIf(50)(traces.SpanAttributes['maple_ai.agent.name'], traces.SpanAttributes['maple_ai.agent.name'] != '') AS agentNames
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN (SELECT
          traces.TraceId AS TraceId
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.SpanAttributes, 'maple_ai.session.id') AND traces.SpanAttributes['maple_ai.session.id'] != '')
          AND traces.SpanAttributes['maple_ai.session.id'] = 'wrun_sql_catalog')
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-01 10:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-03 14:15:00', 9))
        GROUP BY turnKey
        ORDER BY startTime ASC
        LIMIT 1001
        FORMAT JSON

-- builder:ai-sessions:aiSessionTotalsQuery:default
SELECT
          uniqExact(traces.TraceId) AS traceCount,
          toString(min(traces.Timestamp)) AS startTime,
          fromUnixTimestamp64Nano(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration))) AS endTime,
          intDiv(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) - toUnixTimestamp64Nano(min(traces.Timestamp)), 1000000) AS durationMs,
          count() AS spanCount,
          countIf(traces.SpanAttributes['maple_ai.vendor.id'] != '') AS aiSpanCount,
          countIf(traces.SpanAttributes['maple_ai.llm_call'] = '1') AS llmCalls,
          countIf(traces.SpanAttributes['maple_ai.tool_call'] = '1') AS toolCalls,
          countIf((traces.SpanAttributes['maple_ai.error'] = '1' OR (traces.SpanAttributes['maple_ai.llm_call'] = '' AND traces.StatusCode = 'Error'))) AS errorSpanCount,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.input_tokens']) + toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cache_write_tokens'])), 0) AS inputTokens,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.output_tokens']) + toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.reasoning_tokens'])), 0) AS outputTokens,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cache_read_tokens'])), 0) AS cacheReadTokens,
          countIf(traces.SpanAttributes['maple_ai.usage.cost'] != '') AS costReporters,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cost'])), 0) AS cost,
          groupUniqArrayIf(50)(traces.SpanAttributes['maple_ai.model'], (traces.SpanAttributes['maple_ai.llm_call'] = '1' AND traces.SpanAttributes['maple_ai.model'] != '')) AS models,
          groupUniqArrayIf(50)(traces.SpanAttributes['maple_ai.agent.name'], traces.SpanAttributes['maple_ai.agent.name'] != '') AS agentNames
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN (SELECT
          traces.TraceId AS TraceId
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.SpanAttributes, 'maple_ai.session.id') AND traces.SpanAttributes['maple_ai.session.id'] != '')
          AND traces.SpanAttributes['maple_ai.session.id'] = 'wrun_sql_catalog')
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-01 10:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-03 14:15:00', 9))
        FORMAT JSON

-- builder:ai-sessions:aiSessionWindowQuery:default
SELECT
          toString(min(traces.Timestamp) - INTERVAL 86400 SECOND) AS startTime,
          toString(max(traces.Timestamp) + INTERVAL 86400 SECOND) AS endTime,
          count() AS spanCount
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND (mapContains(traces.SpanAttributes, 'maple_ai.session.id') AND traces.SpanAttributes['maple_ai.session.id'] != '')
          AND traces.SpanAttributes['maple_ai.session.id'] = 'wrun_sql_catalog'
        FORMAT JSON

-- builder:ai-sessions:aiTraceSpansQuery:default
SELECT
          traces.TraceId AS traceId,
          traces.SpanId AS spanId,
          traces.ParentSpanId AS parentSpanId,
          traces.SpanName AS spanName,
          traces.SpanKind AS spanKind,
          traces.ServiceName AS serviceName,
          traces.Duration / 1000000 AS durationMs,
          traces.StatusCode AS statusCode,
          traces.StatusMessage AS statusMessage,
          toString(traces.Timestamp) AS timestamp,
          mapFilter((k, v) -> (((k IN ('maple_ai.session.id', 'maple_ai.vendor.id', 'maple_ai.vendor.version', 'maple_ai.agent.name', 'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.system', 'gen_ai.request.model', 'gen_ai.request.max_tokens', 'gen_ai.request.choice.count', 'gen_ai.request.temperature', 'gen_ai.request.top_p', 'gen_ai.request.top_k', 'gen_ai.request.stop_sequences', 'gen_ai.request.frequency_penalty', 'gen_ai.request.presence_penalty', 'gen_ai.request.encoding_formats', 'gen_ai.request.seed', 'gen_ai.openai.request.seed', 'gen_ai.request.stream', 'gen_ai.request.reasoning.level', 'gen_ai.request.previous_response.id', 'gen_ai.request.stream_cursor', 'gen_ai.response.id', 'gen_ai.response.model', 'gen_ai.response.finish_reasons', 'gen_ai.response.finish_reason', 'gen_ai.response.status', 'gen_ai.response.time_to_first_chunk', 'gen_ai.output.type', 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.input_tokens.cached', 'gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_write.input_tokens', 'maple_ai.llm_call', 'maple_ai.tool_call', 'maple_ai.error', 'maple_ai.usage.input_tokens', 'maple_ai.usage.cache_read_tokens', 'maple_ai.usage.cache_write_tokens', 'maple_ai.usage.output_tokens', 'maple_ai.usage.reasoning_tokens', 'maple_ai.usage.cost', 'gen_ai.conversation.id', 'gen_ai.conversation.compacted', 'gen_ai.agent.id', 'gen_ai.agent.name', 'gen_ai.agent.description', 'gen_ai.agent.version', 'gen_ai.tool.name', 'gen_ai.tool.call.id', 'gen_ai.tool.description', 'gen_ai.tool.type', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result', 'gen_ai.tool.definitions', 'gen_ai.system_instructions', 'gen_ai.input.messages', 'gen_ai.prompt', 'gen_ai.output.messages', 'gen_ai.completion', 'gen_ai.data_source.id', 'gen_ai.retrieval.query.text', 'gen_ai.retrieval.top_k', 'gen_ai.retrieval.documents', 'gen_ai.memory.store.id', 'gen_ai.memory.record.id', 'gen_ai.memory.record.count', 'gen_ai.memory.query.text', 'gen_ai.memory.records', 'gen_ai.embeddings.dimension.count', 'gen_ai.evaluation.name', 'gen_ai.evaluation.score.value', 'gen_ai.evaluation.score.label', 'gen_ai.evaluation.explanation', 'gen_ai.prompt.name', 'gen_ai.prompt.version', 'gen_ai.workflow.name', 'span.metadata.attempt_index', 'span.metadata.status_code', 'trace.metadata.openrouter.provider_name', 'error.type', 'server.address', 'server.port', 'ai.model.provider', 'ai.model.id', 'ai.response.id', 'ai.response.model', 'ai.response.finishReason', 'gen_ai.client.operation.time_to_first_chunk', 'ai.usage.cachedInputTokens', 'ai.usage.inputTokenDetails.cacheReadTokens', 'ai.usage.inputTokenDetails.cacheWriteTokens', 'ai.telemetry.functionId', 'ai.toolCall.name', 'ai.toolCall.id', 'ai.toolCall.args', 'ai.toolCall.result', 'ai.prompt.tools', 'ai.prompt.messages', 'ai.prompt', 'llm.provider', 'llm.system', 'llm.model_name', 'llm.finish_reason', 'llm.token_count.prompt_details.cache_read', 'tool.name', 'tool.description', 'llm.tools', 'openinference.span.kind', 'tool.parameters', 'input.value', 'output.value', 'eve.turn.id', 'maple_ai.turn.id', 'mcp.method.name') OR k LIKE 'gen_ai.prompt.variable.%') OR k LIKE 'llm.input_messages.%') OR k LIKE 'llm.output_messages.%'), traces.SpanAttributes) AS spanAttributes
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId = '7f3a4b5c6d7e8f901234567890abcdef'
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-01 10:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-03 14:15:00', 9))
        ORDER BY timestamp ASC, spanId ASC
        LIMIT 2000
        FORMAT JSON

-- builder:ai-sessions:aiTraceSpansQuery:traces-app-scope
SELECT
          traces.TraceId AS traceId,
          traces.SpanId AS spanId,
          traces.ParentSpanId AS parentSpanId,
          traces.SpanName AS spanName,
          traces.SpanKind AS spanKind,
          traces.ServiceName AS serviceName,
          traces.Duration / 1000000 AS durationMs,
          traces.StatusCode AS statusCode,
          traces.StatusMessage AS statusMessage,
          toString(traces.Timestamp) AS timestamp,
          mapFilter((k, v) -> (((k IN ('maple_ai.session.id', 'maple_ai.vendor.id', 'maple_ai.vendor.version', 'maple_ai.agent.name', 'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.system', 'gen_ai.request.model', 'gen_ai.request.max_tokens', 'gen_ai.request.choice.count', 'gen_ai.request.temperature', 'gen_ai.request.top_p', 'gen_ai.request.top_k', 'gen_ai.request.stop_sequences', 'gen_ai.request.frequency_penalty', 'gen_ai.request.presence_penalty', 'gen_ai.request.encoding_formats', 'gen_ai.request.seed', 'gen_ai.openai.request.seed', 'gen_ai.request.stream', 'gen_ai.request.reasoning.level', 'gen_ai.request.previous_response.id', 'gen_ai.request.stream_cursor', 'gen_ai.response.id', 'gen_ai.response.model', 'gen_ai.response.finish_reasons', 'gen_ai.response.finish_reason', 'gen_ai.response.status', 'gen_ai.response.time_to_first_chunk', 'gen_ai.output.type', 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.input_tokens.cached', 'gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_write.input_tokens', 'maple_ai.llm_call', 'maple_ai.tool_call', 'maple_ai.error', 'maple_ai.usage.input_tokens', 'maple_ai.usage.cache_read_tokens', 'maple_ai.usage.cache_write_tokens', 'maple_ai.usage.output_tokens', 'maple_ai.usage.reasoning_tokens', 'maple_ai.usage.cost', 'gen_ai.conversation.id', 'gen_ai.conversation.compacted', 'gen_ai.agent.id', 'gen_ai.agent.name', 'gen_ai.agent.description', 'gen_ai.agent.version', 'gen_ai.tool.name', 'gen_ai.tool.call.id', 'gen_ai.tool.description', 'gen_ai.tool.type', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result', 'gen_ai.tool.definitions', 'gen_ai.system_instructions', 'gen_ai.input.messages', 'gen_ai.prompt', 'gen_ai.output.messages', 'gen_ai.completion', 'gen_ai.data_source.id', 'gen_ai.retrieval.query.text', 'gen_ai.retrieval.top_k', 'gen_ai.retrieval.documents', 'gen_ai.memory.store.id', 'gen_ai.memory.record.id', 'gen_ai.memory.record.count', 'gen_ai.memory.query.text', 'gen_ai.memory.records', 'gen_ai.embeddings.dimension.count', 'gen_ai.evaluation.name', 'gen_ai.evaluation.score.value', 'gen_ai.evaluation.score.label', 'gen_ai.evaluation.explanation', 'gen_ai.prompt.name', 'gen_ai.prompt.version', 'gen_ai.workflow.name', 'span.metadata.attempt_index', 'span.metadata.status_code', 'trace.metadata.openrouter.provider_name', 'error.type', 'server.address', 'server.port', 'ai.model.provider', 'ai.model.id', 'ai.response.id', 'ai.response.model', 'ai.response.finishReason', 'gen_ai.client.operation.time_to_first_chunk', 'ai.usage.cachedInputTokens', 'ai.usage.inputTokenDetails.cacheReadTokens', 'ai.usage.inputTokenDetails.cacheWriteTokens', 'ai.telemetry.functionId', 'ai.toolCall.name', 'ai.toolCall.id', 'ai.toolCall.args', 'ai.toolCall.result', 'ai.prompt.tools', 'ai.prompt.messages', 'ai.prompt', 'llm.provider', 'llm.system', 'llm.model_name', 'llm.finish_reason', 'llm.token_count.prompt_details.cache_read', 'tool.name', 'tool.description', 'llm.tools', 'openinference.span.kind', 'tool.parameters', 'input.value', 'output.value', 'eve.turn.id', 'maple_ai.turn.id', 'mcp.method.name') OR k LIKE 'gen_ai.prompt.variable.%') OR k LIKE 'llm.input_messages.%') OR k LIKE 'llm.output_messages.%'), traces.SpanAttributes) AS spanAttributes
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN ('7f3a4b5c6d7e8f901234567890abcdef', '0123456789abcdef0123456789abcdef')
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-01 10:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-03 14:15:00', 9))
          AND traces.SpanAttributes['maple_ai.vendor.id'] = ''
        ORDER BY timestamp ASC, spanId ASC
        LIMIT 2000
        FORMAT JSON

-- builder:ai-sessions:aiTraceSummaryQuery:default
SELECT
          if(coalesce(nullIf(traces.SpanAttributes['maple_ai.turn.id'], ''), nullIf(traces.SpanAttributes['gen_ai.conversation.id'], ''), nullIf(traces.SpanAttributes['eve.turn.id'], ''), '') != '', coalesce(nullIf(traces.SpanAttributes['maple_ai.turn.id'], ''), nullIf(traces.SpanAttributes['gen_ai.conversation.id'], ''), nullIf(traces.SpanAttributes['eve.turn.id'], ''), ''), traces.TraceId) AS turnKey,
          max(coalesce(nullIf(traces.SpanAttributes['maple_ai.turn.id'], ''), nullIf(traces.SpanAttributes['gen_ai.conversation.id'], ''), nullIf(traces.SpanAttributes['eve.turn.id'], ''), '')) AS conversationId,
          groupUniqArray(traces.TraceId) AS traceIds,
          toString(min(traces.Timestamp)) AS startTime,
          fromUnixTimestamp64Nano(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration))) AS endTime,
          intDiv(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) - toUnixTimestamp64Nano(min(traces.Timestamp)), 1000000) AS durationMs,
          count() AS spanCount,
          countIf(traces.SpanAttributes['maple_ai.vendor.id'] != '') AS aiSpanCount,
          countIf(traces.SpanAttributes['maple_ai.llm_call'] = '1') AS llmCalls,
          countIf(traces.SpanAttributes['maple_ai.tool_call'] = '1') AS toolCalls,
          countIf((traces.SpanAttributes['maple_ai.error'] = '1' OR (traces.SpanAttributes['maple_ai.llm_call'] = '' AND traces.StatusCode = 'Error'))) AS errorSpanCount,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.input_tokens']) + toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cache_write_tokens'])), 0) AS inputTokens,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.output_tokens']) + toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.reasoning_tokens'])), 0) AS outputTokens,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cache_read_tokens'])), 0) AS cacheReadTokens,
          countIf(traces.SpanAttributes['maple_ai.usage.cost'] != '') AS costReporters,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cost'])), 0) AS cost,
          groupUniqArrayIf(50)(traces.SpanAttributes['maple_ai.model'], (traces.SpanAttributes['maple_ai.llm_call'] = '1' AND traces.SpanAttributes['maple_ai.model'] != '')) AS models,
          groupUniqArrayIf(50)(traces.SpanAttributes['maple_ai.agent.name'], traces.SpanAttributes['maple_ai.agent.name'] != '') AS agentNames
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId = '7f3a4b5c6d7e8f901234567890abcdef'
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-01 10:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-03 14:15:00', 9))
        GROUP BY turnKey
        ORDER BY startTime ASC
        LIMIT 1001
        FORMAT JSON

-- builder:ai-sessions:aiTraceTotalsQuery:default
SELECT
          uniqExact(traces.TraceId) AS traceCount,
          toString(min(traces.Timestamp)) AS startTime,
          fromUnixTimestamp64Nano(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration))) AS endTime,
          intDiv(max(toUnixTimestamp64Nano(traces.Timestamp) + toInt64(traces.Duration)) - toUnixTimestamp64Nano(min(traces.Timestamp)), 1000000) AS durationMs,
          count() AS spanCount,
          countIf(traces.SpanAttributes['maple_ai.vendor.id'] != '') AS aiSpanCount,
          countIf(traces.SpanAttributes['maple_ai.llm_call'] = '1') AS llmCalls,
          countIf(traces.SpanAttributes['maple_ai.tool_call'] = '1') AS toolCalls,
          countIf((traces.SpanAttributes['maple_ai.error'] = '1' OR (traces.SpanAttributes['maple_ai.llm_call'] = '' AND traces.StatusCode = 'Error'))) AS errorSpanCount,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.input_tokens']) + toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cache_write_tokens'])), 0) AS inputTokens,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.output_tokens']) + toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.reasoning_tokens'])), 0) AS outputTokens,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cache_read_tokens'])), 0) AS cacheReadTokens,
          countIf(traces.SpanAttributes['maple_ai.usage.cost'] != '') AS costReporters,
          ifNotFinite(sum(toFloat64OrZero(traces.SpanAttributes['maple_ai.usage.cost'])), 0) AS cost,
          groupUniqArrayIf(50)(traces.SpanAttributes['maple_ai.model'], (traces.SpanAttributes['maple_ai.llm_call'] = '1' AND traces.SpanAttributes['maple_ai.model'] != '')) AS models,
          groupUniqArrayIf(50)(traces.SpanAttributes['maple_ai.agent.name'], traces.SpanAttributes['maple_ai.agent.name'] != '') AS agentNames
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId = '7f3a4b5c6d7e8f901234567890abcdef'
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-01 10:30:00', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-03 14:15:00', 9))
        FORMAT JSON

-- builder:ai-sessions:aiTraceWindowQuery:default
SELECT
          toString(min(traces.Timestamp) - INTERVAL 86400 SECOND) AS startTime,
          toString(max(traces.Timestamp) + INTERVAL 86400 SECOND) AS endTime,
          count() AS spanCount
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.TraceId = '7f3a4b5c6d7e8f901234567890abcdef'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId = '7f3a4b5c6d7e8f901234567890abcdef')
        FORMAT JSON

-- builder:ai-tools:aiToolDescriptionQuery:default
SELECT
          argMax(ai_trace_index.ToolDescription, ai_trace_index.Timestamp) AS description
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces'
          AND ai_trace_index.ToolDescription != ''
        FORMAT JSON

-- builder:ai-tools:aiToolErrorBreakdownQuery:default
SELECT
          failing_tool_calls.modelName AS model,
          failing_tool_calls.service AS service,
          count() AS calls
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces'
          AND ai_trace_index.ServiceName = 'agent'
          AND if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) = 'claude-sonnet-5'
          AND ai_trace_index.IsError = 1) AS failing_tool_calls
        WHERE failing_tool_calls.fingerprint = '12345678901234567890'
        GROUP BY model, service
        ORDER BY calls DESC, model ASC, service ASC
        LIMIT 100
        FORMAT JSON

-- builder:ai-tools:aiToolErrorOccurrencesQuery:default
SELECT
          toString(failing_tool_calls.ts) AS timestamp,
          failing_tool_calls.traceId AS traceId,
          failing_tool_calls.spanId AS spanId,
          failing_tool_calls.sessionKey AS sessionId,
          failing_tool_calls.vendor AS vendorId,
          failing_tool_calls.agent AS agentName,
          failing_tool_calls.modelName AS model,
          failing_tool_calls.service AS service,
          failing_tool_calls.errorType AS errorType,
          failing_tool_calls.failureMessage AS message,
          failing_tool_calls.durationNs AS durationNs
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces'
          AND ai_trace_index.ServiceName = 'agent'
          AND if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) = 'claude-sonnet-5'
          AND ai_trace_index.IsError = 1) AS failing_tool_calls
        WHERE failing_tool_calls.fingerprint = '12345678901234567890'
          AND failing_tool_calls.sessionKey = 'wrun_sql_catalog'
          AND failing_tool_calls.failureMessage = '{"result":"Invalid tool input: Missing key\\n  at [\\"claim\\"]"}'
          AND (failing_tool_calls.ts < '2026-01-02 11:45:30.000000000' OR (failing_tool_calls.ts = '2026-01-02 11:45:30.000000000' AND failing_tool_calls.spanId < '00000000000007d1'))
        ORDER BY timestamp DESC, spanId DESC
        LIMIT 25
        FORMAT JSON

-- builder:ai-tools:aiToolErrorPayloadsQuery:default
SELECT
          traces.TraceId AS traceId,
          traces.SpanId AS spanId,
          traces.StatusCode AS statusCode,
          mapApply((k, v) -> (k, leftUTF8(v, 16384)), mapFilter((k, v) -> (((k IN ('maple_ai.session.id', 'maple_ai.vendor.id', 'maple_ai.vendor.version', 'maple_ai.agent.name', 'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.system', 'gen_ai.request.model', 'gen_ai.request.max_tokens', 'gen_ai.request.choice.count', 'gen_ai.request.temperature', 'gen_ai.request.top_p', 'gen_ai.request.top_k', 'gen_ai.request.stop_sequences', 'gen_ai.request.frequency_penalty', 'gen_ai.request.presence_penalty', 'gen_ai.request.encoding_formats', 'gen_ai.request.seed', 'gen_ai.openai.request.seed', 'gen_ai.request.stream', 'gen_ai.request.reasoning.level', 'gen_ai.request.previous_response.id', 'gen_ai.request.stream_cursor', 'gen_ai.response.id', 'gen_ai.response.model', 'gen_ai.response.finish_reasons', 'gen_ai.response.finish_reason', 'gen_ai.response.status', 'gen_ai.response.time_to_first_chunk', 'gen_ai.output.type', 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.input_tokens.cached', 'gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_write.input_tokens', 'maple_ai.llm_call', 'maple_ai.tool_call', 'maple_ai.error', 'maple_ai.usage.input_tokens', 'maple_ai.usage.cache_read_tokens', 'maple_ai.usage.cache_write_tokens', 'maple_ai.usage.output_tokens', 'maple_ai.usage.reasoning_tokens', 'maple_ai.usage.cost', 'gen_ai.conversation.id', 'gen_ai.conversation.compacted', 'gen_ai.agent.id', 'gen_ai.agent.name', 'gen_ai.agent.description', 'gen_ai.agent.version', 'gen_ai.tool.name', 'gen_ai.tool.call.id', 'gen_ai.tool.description', 'gen_ai.tool.type', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result', 'gen_ai.tool.definitions', 'gen_ai.system_instructions', 'gen_ai.input.messages', 'gen_ai.prompt', 'gen_ai.output.messages', 'gen_ai.completion', 'gen_ai.data_source.id', 'gen_ai.retrieval.query.text', 'gen_ai.retrieval.top_k', 'gen_ai.retrieval.documents', 'gen_ai.memory.store.id', 'gen_ai.memory.record.id', 'gen_ai.memory.record.count', 'gen_ai.memory.query.text', 'gen_ai.memory.records', 'gen_ai.embeddings.dimension.count', 'gen_ai.evaluation.name', 'gen_ai.evaluation.score.value', 'gen_ai.evaluation.score.label', 'gen_ai.evaluation.explanation', 'gen_ai.prompt.name', 'gen_ai.prompt.version', 'gen_ai.workflow.name', 'span.metadata.attempt_index', 'span.metadata.status_code', 'trace.metadata.openrouter.provider_name', 'error.type', 'server.address', 'server.port', 'ai.model.provider', 'ai.model.id', 'ai.response.id', 'ai.response.model', 'ai.response.finishReason', 'gen_ai.client.operation.time_to_first_chunk', 'ai.usage.cachedInputTokens', 'ai.usage.inputTokenDetails.cacheReadTokens', 'ai.usage.inputTokenDetails.cacheWriteTokens', 'ai.telemetry.functionId', 'ai.toolCall.name', 'ai.toolCall.id', 'ai.toolCall.args', 'ai.toolCall.result', 'ai.prompt.tools', 'ai.prompt.messages', 'ai.prompt', 'llm.provider', 'llm.system', 'llm.model_name', 'llm.finish_reason', 'llm.token_count.prompt_details.cache_read', 'tool.name', 'tool.description', 'llm.tools', 'openinference.span.kind', 'tool.parameters', 'input.value', 'output.value', 'eve.turn.id', 'maple_ai.turn.id', 'mcp.method.name') OR k LIKE 'gen_ai.prompt.variable.%') OR k LIKE 'llm.input_messages.%') OR k LIKE 'llm.output_messages.%'), traces.SpanAttributes)) AS spanAttributes,
          mapApply((k, v) -> (k, length(v)), mapFilter((k, v) -> lengthUTF8(v) > 16384, mapFilter((k, v) -> (((k IN ('maple_ai.session.id', 'maple_ai.vendor.id', 'maple_ai.vendor.version', 'maple_ai.agent.name', 'gen_ai.operation.name', 'gen_ai.provider.name', 'gen_ai.system', 'gen_ai.request.model', 'gen_ai.request.max_tokens', 'gen_ai.request.choice.count', 'gen_ai.request.temperature', 'gen_ai.request.top_p', 'gen_ai.request.top_k', 'gen_ai.request.stop_sequences', 'gen_ai.request.frequency_penalty', 'gen_ai.request.presence_penalty', 'gen_ai.request.encoding_formats', 'gen_ai.request.seed', 'gen_ai.openai.request.seed', 'gen_ai.request.stream', 'gen_ai.request.reasoning.level', 'gen_ai.request.previous_response.id', 'gen_ai.request.stream_cursor', 'gen_ai.response.id', 'gen_ai.response.model', 'gen_ai.response.finish_reasons', 'gen_ai.response.finish_reason', 'gen_ai.response.status', 'gen_ai.response.time_to_first_chunk', 'gen_ai.output.type', 'gen_ai.usage.cache_read.input_tokens', 'gen_ai.usage.input_tokens.cached', 'gen_ai.usage.cache_creation.input_tokens', 'gen_ai.usage.cache_write.input_tokens', 'maple_ai.llm_call', 'maple_ai.tool_call', 'maple_ai.error', 'maple_ai.usage.input_tokens', 'maple_ai.usage.cache_read_tokens', 'maple_ai.usage.cache_write_tokens', 'maple_ai.usage.output_tokens', 'maple_ai.usage.reasoning_tokens', 'maple_ai.usage.cost', 'gen_ai.conversation.id', 'gen_ai.conversation.compacted', 'gen_ai.agent.id', 'gen_ai.agent.name', 'gen_ai.agent.description', 'gen_ai.agent.version', 'gen_ai.tool.name', 'gen_ai.tool.call.id', 'gen_ai.tool.description', 'gen_ai.tool.type', 'gen_ai.tool.call.arguments', 'gen_ai.tool.call.result', 'gen_ai.tool.definitions', 'gen_ai.system_instructions', 'gen_ai.input.messages', 'gen_ai.prompt', 'gen_ai.output.messages', 'gen_ai.completion', 'gen_ai.data_source.id', 'gen_ai.retrieval.query.text', 'gen_ai.retrieval.top_k', 'gen_ai.retrieval.documents', 'gen_ai.memory.store.id', 'gen_ai.memory.record.id', 'gen_ai.memory.record.count', 'gen_ai.memory.query.text', 'gen_ai.memory.records', 'gen_ai.embeddings.dimension.count', 'gen_ai.evaluation.name', 'gen_ai.evaluation.score.value', 'gen_ai.evaluation.score.label', 'gen_ai.evaluation.explanation', 'gen_ai.prompt.name', 'gen_ai.prompt.version', 'gen_ai.workflow.name', 'span.metadata.attempt_index', 'span.metadata.status_code', 'trace.metadata.openrouter.provider_name', 'error.type', 'server.address', 'server.port', 'ai.model.provider', 'ai.model.id', 'ai.response.id', 'ai.response.model', 'ai.response.finishReason', 'gen_ai.client.operation.time_to_first_chunk', 'ai.usage.cachedInputTokens', 'ai.usage.inputTokenDetails.cacheReadTokens', 'ai.usage.inputTokenDetails.cacheWriteTokens', 'ai.telemetry.functionId', 'ai.toolCall.name', 'ai.toolCall.id', 'ai.toolCall.args', 'ai.toolCall.result', 'ai.prompt.tools', 'ai.prompt.messages', 'ai.prompt', 'llm.provider', 'llm.system', 'llm.model_name', 'llm.finish_reason', 'llm.token_count.prompt_details.cache_read', 'tool.name', 'tool.description', 'llm.tools', 'openinference.span.kind', 'tool.parameters', 'input.value', 'output.value', 'eve.turn.id', 'maple_ai.turn.id', 'mcp.method.name') OR k LIKE 'gen_ai.prompt.variable.%') OR k LIKE 'llm.input_messages.%') OR k LIKE 'llm.output_messages.%'), traces.SpanAttributes))) AS cutAttributeBytes
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-02 11:15:00.000000000'
          AND traces.Timestamp <= '2026-01-02 11:45:30.000000000'
          AND (traces.ServiceName, toStartOfFiveMinutes(traces.Timestamp), traces.TraceId) IN (SELECT
          trace_index.ServiceName AS ServiceName,
          trace_index.Bucket AS Bucket,
          trace_index.TraceId AS TraceId
        FROM trace_index
        WHERE trace_index.OrgId = 'org_sql_catalog'
          AND trace_index.TraceId IN ('7f3a4b5c6d7e8f901234567890abcdef')
          AND trace_index.Bucket >= toStartOfFiveMinutes(toDateTime64('2026-01-02 11:15:00.000000000', 9))
          AND trace_index.Bucket <= toDateTime64('2026-01-02 11:45:30.000000000', 9))
          AND (traces.TraceId, traces.SpanId) IN (tuple('7f3a4b5c6d7e8f901234567890abcdef', '00000000000007d0'), tuple('7f3a4b5c6d7e8f901234567890abcdef', '00000000000007d1'))
        FORMAT JSON

-- builder:ai-tools:aiToolErrorSessionsQuery:default
SELECT
          failing_tool_calls.sessionKey AS sessionId,
          anyIf(failing_tool_calls.vendor, failing_tool_calls.vendor != '') AS vendorId,
          anyIf(failing_tool_calls.agent, failing_tool_calls.agent != '') AS agentName,
          anyIf(failing_tool_calls.service, failing_tool_calls.service != '') AS service,
          count() AS hits,
          toString(max(failing_tool_calls.ts)) AS lastSeen
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces'
          AND ai_trace_index.ServiceName = 'agent'
          AND if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) = 'claude-sonnet-5'
          AND ai_trace_index.IsError = 1) AS failing_tool_calls
        WHERE failing_tool_calls.fingerprint = '12345678901234567890'
        GROUP BY sessionId
        ORDER BY hits DESC, sessionId ASC
        LIMIT 50
        FORMAT JSON

-- builder:ai-tools:aiToolErrorsQuery:default
SELECT
          numbered_tool_calls.fingerprint AS fingerprint,
          argMax(numbered_tool_calls.callErrorType, numbered_tool_calls.ts) AS errorType,
          argMax(numbered_tool_calls.failureMessage, numbered_tool_calls.ts) AS message,
          count() AS calls,
          uniqExact(numbered_tool_calls.sessionKey) AS sessions,
          uniqExact(numbered_tool_calls.failureMessage) AS variants,
          toString(min(numbered_tool_calls.ts)) AS firstSeen,
          toString(max(numbered_tool_calls.ts)) AS lastSeen,
          min(numbered_tool_calls.newerCalls) AS callsSince,
          sumMap(map(bucket, toUInt64(1))) AS trend
        FROM (SELECT
          tool_calls.ts AS ts,
          formatDateTime(toStartOfInterval(tool_calls.ts, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          tool_calls.sessionKey AS sessionKey,
          tool_calls.isError AS isError,
          tool_calls.errorType AS callErrorType,
          tool_calls.failureMessage AS failureMessage,
          tool_calls.fingerprint AS fingerprint,
          row_number() OVER (ORDER BY ts DESC, spanId DESC) - 1 AS newerCalls
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces'
          AND ai_trace_index.ServiceName = 'agent'
          AND if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) = 'claude-sonnet-5') AS tool_calls) AS numbered_tool_calls
        WHERE numbered_tool_calls.isError = 1
        GROUP BY fingerprint
        ORDER BY calls DESC, fingerprint ASC
        LIMIT 50
        FORMAT JSON

-- builder:ai-tools:aiToolErrorVariantsQuery:default
SELECT
          failing_tool_calls.failureMessage AS message,
          count() AS calls,
          toString(max(failing_tool_calls.ts)) AS lastSeen
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces'
          AND ai_trace_index.ServiceName = 'agent'
          AND if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) = 'claude-sonnet-5'
          AND ai_trace_index.IsError = 1) AS failing_tool_calls
        WHERE failing_tool_calls.fingerprint = '12345678901234567890'
        GROUP BY message
        ORDER BY calls DESC, message ASC
        LIMIT 20
        FORMAT JSON

-- builder:ai-tools:aiToolsBreakdownsQuery:default
SELECT
          tool_breakdown.toolName AS key,
          count() AS calls,
          uniqExact(tool_breakdown.sessionKey) AS sessions,
          sum(tool_breakdown.isError) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(tool_breakdown.durationNs), 0), 0) AS p50,
          ifNull(ifNotFinite(quantile(0.9)(tool_breakdown.durationNs), 0), 0) AS p90,
          ifNull(ifNotFinite(quantile(0.95)(tool_breakdown.durationNs), 0), 0) AS p95,
          toString(max(tool_breakdown.ts)) AS lastSeen,
          toString(min(tool_breakdown.ts)) AS firstSeen
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) = 'claude-sonnet-5'
          AND ai_trace_index.ToolName ILIKE '%search\\_%'
          AND ai_trace_index.IsError = 1) AS tool_breakdown
        GROUP BY key
        ORDER BY calls DESC, key ASC
        LIMIT 50
        FORMAT JSON

-- builder:ai-tools:aiToolsSeriesQuery:default
SELECT
          formatDateTime(toStartOfInterval(tool_calls.ts, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          if(tool_calls.toolName IN (SELECT
          top_series_keys.rankKey AS topKey
        FROM (SELECT
          series_ranking.toolName AS rankKey,
          count() AS rankCalls
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          trace.traceModel AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1) AS series_ranking
        GROUP BY rankKey
        ORDER BY rankCalls DESC, rankKey ASC
        LIMIT 8) AS top_series_keys), tool_calls.toolName, 'other') AS seriesKey,
          count() AS calls,
          uniqExact(tool_calls.sessionKey) AS sessions,
          sum(tool_calls.isError) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(tool_calls.durationNs), 0), 0) AS p50,
          ifNull(ifNotFinite(quantile(0.9)(tool_calls.durationNs), 0), 0) AS p90,
          ifNull(ifNotFinite(quantile(0.95)(tool_calls.durationNs), 0), 0) AS p95
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          trace.traceModel AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1) AS tool_calls
        GROUP BY bucket, seriesKey
        ORDER BY bucket ASC, calls DESC, seriesKey ASC
        FORMAT JSON

-- builder:ai-tools:aiToolsSeriesQuery:searched
SELECT
          formatDateTime(toStartOfInterval(tool_calls.ts, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          if(tool_calls.toolName IN (SELECT
          top_series_keys.rankKey AS topKey
        FROM (SELECT
          series_ranking.toolName AS rankKey,
          count() AS rankCalls
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          trace.traceModel AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName ILIKE '%search\\_%'
          AND ai_trace_index.IsError = 1) AS series_ranking
        GROUP BY rankKey
        ORDER BY rankCalls DESC, rankKey ASC
        LIMIT 8) AS top_series_keys), tool_calls.toolName, 'other') AS seriesKey,
          count() AS calls,
          uniqExact(tool_calls.sessionKey) AS sessions,
          sum(tool_calls.isError) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(tool_calls.durationNs), 0), 0) AS p50,
          ifNull(ifNotFinite(quantile(0.9)(tool_calls.durationNs), 0), 0) AS p90,
          ifNull(ifNotFinite(quantile(0.95)(tool_calls.durationNs), 0), 0) AS p95
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          trace.traceModel AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName ILIKE '%search\\_%'
          AND ai_trace_index.IsError = 1) AS tool_calls
        GROUP BY bucket, seriesKey
        ORDER BY bucket ASC, calls DESC, seriesKey ASC
        FORMAT JSON

-- builder:ai-tools:aiToolsSeriesQuery:split-none
SELECT
          formatDateTime(toStartOfInterval(tool_calls.ts, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          '' AS seriesKey,
          count() AS calls,
          uniqExact(tool_calls.sessionKey) AS sessions,
          sum(tool_calls.isError) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(tool_calls.durationNs), 0), 0) AS p50,
          ifNull(ifNotFinite(quantile(0.9)(tool_calls.durationNs), 0), 0) AS p90,
          ifNull(ifNotFinite(quantile(0.95)(tool_calls.durationNs), 0), 0) AS p95
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          trace.traceModel AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces') AS tool_calls
        GROUP BY bucket, seriesKey
        ORDER BY bucket ASC, calls DESC, seriesKey ASC
        FORMAT JSON

-- builder:ai-tools:aiToolsSeriesQuery:tool-selected
SELECT
          formatDateTime(toStartOfInterval(tool_calls.ts, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          if(tool_calls.modelName IN (SELECT
          top_series_keys.rankKey AS topKey
        FROM (SELECT
          series_ranking.modelName AS rankKey,
          count() AS rankCalls
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces') AS series_ranking
        GROUP BY rankKey
        ORDER BY rankCalls DESC, rankKey ASC
        LIMIT 8) AS top_series_keys), tool_calls.modelName, 'other') AS seriesKey,
          count() AS calls,
          uniqExact(tool_calls.sessionKey) AS sessions,
          sum(tool_calls.isError) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(tool_calls.durationNs), 0), 0) AS p50,
          ifNull(ifNotFinite(quantile(0.9)(tool_calls.durationNs), 0), 0) AS p90,
          ifNull(ifNotFinite(quantile(0.95)(tool_calls.durationNs), 0), 0) AS p95
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces') AS tool_calls
        GROUP BY bucket, seriesKey
        ORDER BY bucket ASC, calls DESC, seriesKey ASC
        FORMAT JSON

-- builder:ai-tools:aiToolsTotalsQuery:current-only
SELECT
          'current' AS period,
          count() AS calls,
          uniqExact(tool_calls_current.sessionKey) AS sessions,
          sum(tool_calls_current.isError) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(tool_calls_current.durationNs), 0), 0) AS p50,
          ifNull(ifNotFinite(quantile(0.9)(tool_calls_current.durationNs), 0), 0) AS p90,
          ifNull(ifNotFinite(quantile(0.95)(tool_calls_current.durationNs), 0), 0) AS p95,
          if(count() = 0, '', toString(min(tool_calls_current.ts))) AS firstSeen,
          if(count() = 0, '', toString(max(tool_calls_current.ts))) AS lastSeen
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          trace.traceModel AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces') AS tool_calls_current
FORMAT JSON

-- builder:ai-tools:aiToolsTotalsQuery:default
SELECT
          'current' AS period,
          count() AS calls,
          uniqExact(tool_calls_current.sessionKey) AS sessions,
          sum(tool_calls_current.isError) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(tool_calls_current.durationNs), 0), 0) AS p50,
          ifNull(ifNotFinite(quantile(0.9)(tool_calls_current.durationNs), 0), 0) AS p90,
          ifNull(ifNotFinite(quantile(0.95)(tool_calls_current.durationNs), 0), 0) AS p95,
          if(count() = 0, '', toString(min(tool_calls_current.ts))) AS firstSeen,
          if(count() = 0, '', toString(max(tool_calls_current.ts))) AS lastSeen
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces'
          AND if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) = 'claude-sonnet-5'
          AND ai_trace_index.ToolName ILIKE '%search\\_%'
          AND ai_trace_index.IsError = 1) AS tool_calls_current
UNION ALL
SELECT
          'previous' AS period,
          count() AS calls,
          uniqExact(tool_calls_previous.sessionKey) AS sessions,
          sum(tool_calls_previous.isError) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(tool_calls_previous.durationNs), 0), 0) AS p50,
          ifNull(ifNotFinite(quantile(0.9)(tool_calls_previous.durationNs), 0), 0) AS p90,
          ifNull(ifNotFinite(quantile(0.95)(tool_calls_previous.durationNs), 0), 0) AS p95,
          if(count() = 0, '', toString(min(tool_calls_previous.ts))) AS firstSeen,
          if(count() = 0, '', toString(max(tool_calls_previous.ts))) AS lastSeen
        FROM (SELECT
          ai_trace_index.Timestamp AS ts,
          ai_trace_index.TraceId AS traceId,
          ai_trace_index.SpanId AS spanId,
          if(trace.rawSessionId = '', concat('trace:', ai_trace_index.TraceId), trace.rawSessionId) AS sessionKey,
          ai_trace_index.ToolName AS toolName,
          if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) AS modelName,
          trace.traceVendorId AS vendor,
          trace.traceAgentName AS agent,
          ai_trace_index.IsError AS isError,
          ai_trace_index.ServiceName AS service,
          ai_trace_index.ErrorType AS errorType,
          coalesce(nullIf(ai_trace_index.FailedToolCallResult, ''), ai_trace_index.StatusMessage) AS failureMessage,
          toString(ai_trace_index.ErrorFingerprint) AS fingerprint,
          ai_trace_index.Duration AS durationNs
        FROM ai_trace_index
        LEFT JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          ai_trace_index.SpanId AS SpanId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS parentModel
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2025-12-30 06:45:00'
          AND ai_trace_index.Timestamp <= '2026-01-01 10:30:00'
          AND ai_trace_index.Model != ''
        GROUP BY TraceId, SpanId) AS parent ON (ai_trace_index.TraceId = parent.TraceId AND ai_trace_index.ParentSpanId = parent.SpanId)
        INNER JOIN (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2025-12-30 06:45:00'
          AND ai_trace_index.Timestamp <= '2026-01-01 10:30:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS trace ON ai_trace_index.TraceId = trace.TraceId
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2025-12-30 06:45:00'
          AND ai_trace_index.Timestamp <= '2026-01-01 10:30:00'
          AND ai_trace_index.IsToolCall = 1
          AND ai_trace_index.ToolName = 'search_traces'
          AND if(ifNull(parent.parentModel, '') != '', ifNull(parent.parentModel, ''), trace.traceModel) = 'claude-sonnet-5'
          AND ai_trace_index.ToolName ILIKE '%search\\_%'
          AND ai_trace_index.IsError = 1) AS tool_calls_previous
UNION ALL
SELECT
          'window' AS period,
          0 AS calls,
          uniqExact(if(window_traces.rawSessionId = '', concat('trace:', window_traces.TraceId), window_traces.rawSessionId)) AS sessions,
          0 AS errors,
          0 AS p50,
          0 AS p90,
          0 AS p95,
          '' AS firstSeen,
          '' AS lastSeen
        FROM (SELECT
          ai_trace_index.TraceId AS TraceId,
          max(ai_trace_index.SessionId) AS rawSessionId,
          anyIf(ai_trace_index.Model, ai_trace_index.Model != '') AS traceModel,
          argMin(ai_trace_index.VendorId, tuple(if(ai_trace_index.SessionId != '', 0, 1), ai_trace_index.Timestamp)) AS traceVendorId,
          argMin(ai_trace_index.AgentName, if(ai_trace_index.AgentName != '', ai_trace_index.Timestamp, toDateTime('2106-01-01 00:00:00'))) AS traceAgentName
        FROM ai_trace_index
        WHERE ai_trace_index.OrgId = 'org_sql_catalog'
          AND ai_trace_index.Timestamp >= '2026-01-01 10:30:00'
          AND ai_trace_index.Timestamp <= '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING countIf((((ai_trace_index.SessionId != '' OR ai_trace_index.IsLlmCall = 1) OR ai_trace_index.IsToolCall = 1) OR ai_trace_index.AgentName != '')) > 0) AS window_traces
FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:ec2
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.instance_id'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.ec2.network_in.sum', 'aws.ec2.network_out.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.instance_id'] != ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.instance_id'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'sum'
          AND aws_metrics_hourly.MetricName IN ('aws.ec2.network_in.sum', 'aws.ec2.network_out.sum')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.instance_id'] != ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.instance_id'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.ec2.cpu_utilization', 'aws.ec2.status_check_failed')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.instance_id'] != ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.instance_id'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'gauge'
          AND aws_metrics_hourly.MetricName IN ('aws.ec2.cpu_utilization', 'aws.ec2.status_check_failed')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.instance_id'] != ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:ec2-raw
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.instance_id'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.ec2.network_in.sum', 'aws.ec2.network_out.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.instance_id'] != ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.instance_id'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.ec2.cpu_utilization', 'aws.ec2.status_check_failed')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.instance_id'] != ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:ecs
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.service_name'], metrics_sum.Attributes['aws.dimension.cluster_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.service_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.cluster_name'] != ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.service_name'], aws_metrics_hourly.Attributes['aws.dimension.cluster_name'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'sum'
          AND 1 = 0
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.service_name'] != ''
          AND aws_metrics_hourly.Attributes['aws.dimension.cluster_name'] != ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.service_name'], metrics_gauge.Attributes['aws.dimension.cluster_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.ecs.cpu_utilization', 'aws.ecs.memory_utilization')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.service_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.cluster_name'] != ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.service_name'], aws_metrics_hourly.Attributes['aws.dimension.cluster_name'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'gauge'
          AND aws_metrics_hourly.MetricName IN ('aws.ecs.cpu_utilization', 'aws.ecs.memory_utilization')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.service_name'] != ''
          AND aws_metrics_hourly.Attributes['aws.dimension.cluster_name'] != ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 5000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:ecs-raw
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.service_name'], metrics_sum.Attributes['aws.dimension.cluster_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.service_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.cluster_name'] != ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.service_name'], metrics_gauge.Attributes['aws.dimension.cluster_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.ecs.cpu_utilization', 'aws.ecs.memory_utilization')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.service_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.cluster_name'] != ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 5000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:lambda
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.function_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.lambda.invocations.sum', 'aws.lambda.errors.sum', 'aws.lambda.throttles.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.function_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.resource'] = ''
          AND metrics_sum.Attributes['aws.dimension.executed_version'] = ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.function_name'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'sum'
          AND aws_metrics_hourly.MetricName IN ('aws.lambda.invocations.sum', 'aws.lambda.errors.sum', 'aws.lambda.throttles.sum')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.function_name'] != ''
          AND aws_metrics_hourly.Attributes['aws.dimension.resource'] = ''
          AND aws_metrics_hourly.Attributes['aws.dimension.executed_version'] = ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.function_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.lambda.duration')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.function_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.resource'] = ''
          AND metrics_gauge.Attributes['aws.dimension.executed_version'] = ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.function_name'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'gauge'
          AND aws_metrics_hourly.MetricName IN ('aws.lambda.duration')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.function_name'] != ''
          AND aws_metrics_hourly.Attributes['aws.dimension.resource'] = ''
          AND aws_metrics_hourly.Attributes['aws.dimension.executed_version'] = ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:lambda-raw
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.function_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.lambda.invocations.sum', 'aws.lambda.errors.sum', 'aws.lambda.throttles.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.function_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.resource'] = ''
          AND metrics_sum.Attributes['aws.dimension.executed_version'] = ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.function_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.lambda.duration')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.function_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.resource'] = ''
          AND metrics_gauge.Attributes['aws.dimension.executed_version'] = ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:loadBalancers
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.load_balancer'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.application_elb.request_count.sum', 'aws.application_elb.http_code_target_5xx_count.sum', 'aws.application_elb.http_code_elb_5xx_count.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.load_balancer'] != ''
          AND metrics_sum.Attributes['aws.dimension.target_group'] = ''
          AND metrics_sum.Attributes['aws.dimension.availability_zone'] = ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.load_balancer'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'sum'
          AND aws_metrics_hourly.MetricName IN ('aws.application_elb.request_count.sum', 'aws.application_elb.http_code_target_5xx_count.sum', 'aws.application_elb.http_code_elb_5xx_count.sum')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.load_balancer'] != ''
          AND aws_metrics_hourly.Attributes['aws.dimension.target_group'] = ''
          AND aws_metrics_hourly.Attributes['aws.dimension.availability_zone'] = ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.load_balancer'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.application_elb.target_response_time')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.load_balancer'] != ''
          AND metrics_gauge.Attributes['aws.dimension.target_group'] = ''
          AND metrics_gauge.Attributes['aws.dimension.availability_zone'] = ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.load_balancer'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'gauge'
          AND aws_metrics_hourly.MetricName IN ('aws.application_elb.target_response_time')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.load_balancer'] != ''
          AND aws_metrics_hourly.Attributes['aws.dimension.target_group'] = ''
          AND aws_metrics_hourly.Attributes['aws.dimension.availability_zone'] = ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:loadBalancers-raw
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.load_balancer'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.application_elb.request_count.sum', 'aws.application_elb.http_code_target_5xx_count.sum', 'aws.application_elb.http_code_elb_5xx_count.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.load_balancer'] != ''
          AND metrics_sum.Attributes['aws.dimension.target_group'] = ''
          AND metrics_sum.Attributes['aws.dimension.availability_zone'] = ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.load_balancer'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.application_elb.target_response_time')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.load_balancer'] != ''
          AND metrics_gauge.Attributes['aws.dimension.target_group'] = ''
          AND metrics_gauge.Attributes['aws.dimension.availability_zone'] = ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:rds
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.db_instance_identifier'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.db_instance_identifier'] != ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.db_instance_identifier'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'sum'
          AND 1 = 0
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.db_instance_identifier'] != ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.db_instance_identifier'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.rds.cpu_utilization', 'aws.rds.database_connections', 'aws.rds.free_storage_space', 'aws.rds.freeable_memory')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.db_instance_identifier'] != ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.db_instance_identifier'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'gauge'
          AND aws_metrics_hourly.MetricName IN ('aws.rds.cpu_utilization', 'aws.rds.database_connections', 'aws.rds.free_storage_space', 'aws.rds.freeable_memory')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.db_instance_identifier'] != ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:rds-raw
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.db_instance_identifier'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.db_instance_identifier'] != ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.db_instance_identifier'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.rds.cpu_utilization', 'aws.rds.database_connections', 'aws.rds.free_storage_space', 'aws.rds.freeable_memory')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.db_instance_identifier'] != ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:sqs
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.queue_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.sqs.number_of_messages_sent.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.queue_name'] != ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.queue_name'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'sum'
          AND aws_metrics_hourly.MetricName IN ('aws.sqs.number_of_messages_sent.sum')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.queue_name'] != ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.queue_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.sqs.approximate_number_of_messages_visible', 'aws.sqs.approximate_age_of_oldest_message')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.queue_name'] != ''
          AND (TimeUnix < if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR) OR TimeUnix >= toStartOfHour(toDateTime('2026-01-03 14:15:00')))
        GROUP BY keys, metric
UNION ALL
SELECT
          [aws_metrics_hourly.Attributes['aws.dimension.queue_name'], aws_metrics_hourly.CloudRegion, aws_metrics_hourly.CloudAccountId] AS keys,
          aws_metrics_hourly.MetricName AS metric,
          sum(aws_metrics_hourly.Total) AS total,
          sum(aws_metrics_hourly.Samples) AS samples,
          max(aws_metrics_hourly.Peak) AS peak,
          max(aws_metrics_hourly.LastSeen) AS lastSeen
        FROM aws_metrics_hourly
        WHERE aws_metrics_hourly.OrgId = 'org_sql_catalog'
          AND aws_metrics_hourly.MetricType = 'gauge'
          AND aws_metrics_hourly.MetricName IN ('aws.sqs.approximate_number_of_messages_visible', 'aws.sqs.approximate_age_of_oldest_message')
          AND aws_metrics_hourly.Hour >= if(toDateTime('2026-01-01 10:30:00') = toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')), toStartOfHour(toDateTime('2026-01-01 10:30:00')) + INTERVAL 1 HOUR)
          AND aws_metrics_hourly.Hour < toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND aws_metrics_hourly.Attributes['aws.dimension.queue_name'] != ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 7500
        FORMAT JSON

-- builder:aws-infra:awsInfraMetricsSQL:sqs-raw
SELECT
          points.keys AS keys,
          points.metric AS metric,
          sum(points.total) AS total,
          sum(points.samples) AS samples,
          max(points.peak) AS peak,
          max(points.lastSeen) AS lastSeen
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.queue_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.MetricName AS metric,
          sum(metrics_sum.Value) AS total,
          count() AS samples,
          max(metrics_sum.Value) AS peak,
          max(toDateTime(metrics_sum.TimeUnix)) AS lastSeen
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.sqs.number_of_messages_sent.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.queue_name'] != ''
        GROUP BY keys, metric
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.queue_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.MetricName AS metric,
          sum(metrics_gauge.Value) AS total,
          count() AS samples,
          max(metrics_gauge.Value) AS peak,
          max(toDateTime(metrics_gauge.TimeUnix)) AS lastSeen
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.sqs.approximate_number_of_messages_visible', 'aws.sqs.approximate_age_of_oldest_message')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.queue_name'] != ''
        GROUP BY keys, metric
) AS points
        GROUP BY keys, metric
        ORDER BY keys ASC, metric ASC
        LIMIT 7500
        FORMAT JSON

-- builder:aws-infra:awsInfraPresenceSQL:default
SELECT
          metric_catalog.MetricName AS metric
        FROM metric_catalog
        WHERE metric_catalog.OrgId = 'org_sql_catalog'
          AND metric_catalog.MetricName IN ('aws.ecs.cpu_utilization', 'aws.ecs.memory_utilization', 'aws.ec2.cpu_utilization', 'aws.ec2.network_in.sum', 'aws.ec2.network_out.sum', 'aws.ec2.status_check_failed', 'aws.application_elb.request_count.sum', 'aws.application_elb.http_code_target_5xx_count.sum', 'aws.application_elb.http_code_elb_5xx_count.sum', 'aws.application_elb.target_response_time', 'aws.rds.cpu_utilization', 'aws.rds.database_connections', 'aws.rds.free_storage_space', 'aws.rds.freeable_memory', 'aws.lambda.invocations.sum', 'aws.lambda.errors.sum', 'aws.lambda.throttles.sum', 'aws.lambda.duration', 'aws.sqs.approximate_number_of_messages_visible', 'aws.sqs.approximate_age_of_oldest_message', 'aws.sqs.number_of_messages_sent.sum')
          AND metric_catalog.Hour >= toStartOfInterval(toDateTime('2026-01-01 10:30:00'), INTERVAL 3600 SECOND)
          AND metric_catalog.Hour <= '2026-01-03 14:15:00'
        GROUP BY metric
        FORMAT JSON

-- builder:aws-infra:awsInfraSparklinesSQL:ec2
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.instance_id'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.instance_id'] != ''
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.instance_id'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.ec2.cpu_utilization')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.instance_id'] != ''
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 1555000
        FORMAT JSON

-- builder:aws-infra:awsInfraSparklinesSQL:ecs
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.service_name'], metrics_sum.Attributes['aws.dimension.cluster_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.service_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.cluster_name'] != ''
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.service_name'], metrics_gauge.Attributes['aws.dimension.cluster_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.ecs.cpu_utilization')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.service_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.cluster_name'] != ''
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 1555000
        FORMAT JSON

-- builder:aws-infra:awsInfraSparklinesSQL:lambda
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.function_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.lambda.invocations.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.function_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.resource'] = ''
          AND metrics_sum.Attributes['aws.dimension.executed_version'] = ''
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.function_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.function_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.resource'] = ''
          AND metrics_gauge.Attributes['aws.dimension.executed_version'] = ''
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 1555000
        FORMAT JSON

-- builder:aws-infra:awsInfraSparklinesSQL:loadBalancers
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.load_balancer'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.application_elb.request_count.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.load_balancer'] != ''
          AND metrics_sum.Attributes['aws.dimension.target_group'] = ''
          AND metrics_sum.Attributes['aws.dimension.availability_zone'] = ''
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.load_balancer'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.load_balancer'] != ''
          AND metrics_gauge.Attributes['aws.dimension.target_group'] = ''
          AND metrics_gauge.Attributes['aws.dimension.availability_zone'] = ''
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 1555000
        FORMAT JSON

-- builder:aws-infra:awsInfraSparklinesSQL:rds
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.db_instance_identifier'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.db_instance_identifier'] != ''
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.db_instance_identifier'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.rds.cpu_utilization')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.db_instance_identifier'] != ''
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 1555000
        FORMAT JSON

-- builder:aws-infra:awsInfraSparklinesSQL:sqs
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.Attributes['aws.dimension.queue_name'], metrics_sum.ResourceAttributes['cloud.region'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.queue_name'] != ''
UNION ALL
SELECT
          [metrics_gauge.Attributes['aws.dimension.queue_name'], metrics_gauge.ResourceAttributes['cloud.region'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.sqs.approximate_number_of_messages_visible')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.queue_name'] != ''
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 1555000
        FORMAT JSON

-- builder:aws-infra:awsInfraTimeseriesSQL:ec2
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.ec2.network_in.sum', 'aws.ec2.network_out.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.instance_id'] != ''
          AND metrics_sum.Attributes['aws.dimension.instance_id'] = 'acme-instance_id'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = '123456789012'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.ec2.cpu_utilization', 'aws.ec2.status_check_failed')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.instance_id'] != ''
          AND metrics_gauge.Attributes['aws.dimension.instance_id'] = 'acme-instance_id'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = '123456789012'
) AS points
        GROUP BY bucket, metric
        ORDER BY bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraTimeseriesSQL:ecs
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.service_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.cluster_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.service_name'] = 'acme-service_name'
          AND metrics_sum.Attributes['aws.dimension.cluster_name'] = 'acme-cluster_name'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = '123456789012'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.ecs.cpu_utilization', 'aws.ecs.memory_utilization')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.service_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.cluster_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.service_name'] = 'acme-service_name'
          AND metrics_gauge.Attributes['aws.dimension.cluster_name'] = 'acme-cluster_name'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = '123456789012'
) AS points
        GROUP BY bucket, metric
        ORDER BY bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraTimeseriesSQL:lambda
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.lambda.invocations.sum', 'aws.lambda.errors.sum', 'aws.lambda.throttles.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.function_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.resource'] = ''
          AND metrics_sum.Attributes['aws.dimension.executed_version'] = ''
          AND metrics_sum.Attributes['aws.dimension.function_name'] = 'acme-function_name'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = '123456789012'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.lambda.duration')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.function_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.resource'] = ''
          AND metrics_gauge.Attributes['aws.dimension.executed_version'] = ''
          AND metrics_gauge.Attributes['aws.dimension.function_name'] = 'acme-function_name'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = '123456789012'
) AS points
        GROUP BY bucket, metric
        ORDER BY bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraTimeseriesSQL:loadBalancers
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.application_elb.request_count.sum', 'aws.application_elb.http_code_target_5xx_count.sum', 'aws.application_elb.http_code_elb_5xx_count.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.load_balancer'] != ''
          AND metrics_sum.Attributes['aws.dimension.target_group'] = ''
          AND metrics_sum.Attributes['aws.dimension.availability_zone'] = ''
          AND metrics_sum.Attributes['aws.dimension.load_balancer'] = 'acme-load_balancer'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = '123456789012'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.application_elb.target_response_time')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.load_balancer'] != ''
          AND metrics_gauge.Attributes['aws.dimension.target_group'] = ''
          AND metrics_gauge.Attributes['aws.dimension.availability_zone'] = ''
          AND metrics_gauge.Attributes['aws.dimension.load_balancer'] = 'acme-load_balancer'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = '123456789012'
) AS points
        GROUP BY bucket, metric
        ORDER BY bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraTimeseriesSQL:rds
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.db_instance_identifier'] != ''
          AND metrics_sum.Attributes['aws.dimension.db_instance_identifier'] = 'acme-db_instance_identifier'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = '123456789012'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.rds.cpu_utilization', 'aws.rds.database_connections', 'aws.rds.free_storage_space', 'aws.rds.freeable_memory')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.db_instance_identifier'] != ''
          AND metrics_gauge.Attributes['aws.dimension.db_instance_identifier'] = 'acme-db_instance_identifier'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = '123456789012'
) AS points
        GROUP BY bucket, metric
        ORDER BY bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:aws-infra:awsInfraTimeseriesSQL:sqs
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('aws.sqs.number_of_messages_sent.sum')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['aws.dimension.queue_name'] != ''
          AND metrics_sum.Attributes['aws.dimension.queue_name'] = 'acme-queue_name'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = '123456789012'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('aws.sqs.approximate_number_of_messages_visible', 'aws.sqs.approximate_age_of_oldest_message')
          AND TimeUnix >= toDateTime('2026-01-01 10:30:00')
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.Attributes['aws.dimension.queue_name'] != ''
          AND metrics_gauge.Attributes['aws.dimension.queue_name'] = 'acme-queue_name'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'us-east-1'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = '123456789012'
) AS points
        GROUP BY bucket, metric
        ORDER BY bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:billing-usage:dailyProductEventCountQuery:default
SELECT
          toStartOfInterval(product_events.Timestamp, INTERVAL 86400 SECOND) AS day,
          count() AS events
        FROM product_events
        WHERE product_events.OrgId = 'org_sql_catalog'
          AND product_events.Timestamp >= toDateTime('2026-01-01 10:30:00')
          AND product_events.Timestamp <= toDateTime('2026-01-03 14:15:00')
          AND product_events.Kind != 'navigation'
        GROUP BY day
        ORDER BY day ASC
        FORMAT JSON

-- builder:billing-usage:dailySessionCountQuery:default
SELECT
          toStartOfInterval(session_replays.StartTime, INTERVAL 86400 SECOND) AS day,
          uniqExact(session_replays.SessionId) AS sessions
        FROM session_replays
        WHERE session_replays.OrgId = 'org_sql_catalog'
          AND session_replays.StartTime >= toDateTime('2026-01-01 10:30:00')
          AND session_replays.StartTime <= toDateTime('2026-01-03 14:15:00')
        GROUP BY day
        ORDER BY day ASC
        FORMAT JSON

-- builder:billing-usage:dailySignalVolumeQuery:default
SELECT
          toStartOfInterval(service_usage.Hour, INTERVAL 86400 SECOND) AS day,
          sum(service_usage.LogSizeBytes) AS logBytes,
          sum(service_usage.TraceSizeBytes) AS traceBytes,
          sum(service_usage.SumMetricSizeBytes) + sum(service_usage.GaugeMetricSizeBytes) + sum(service_usage.HistogramMetricSizeBytes) + sum(service_usage.ExpHistogramMetricSizeBytes) AS metricBytes,
          sum(service_usage.ProfileSizeBytes) AS profileBytes
        FROM service_usage
        WHERE service_usage.OrgId = 'org_sql_catalog'
          AND service_usage.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND service_usage.Hour <= toStartOfHour(toDateTime('2026-01-03 14:15:00'))
        GROUP BY day
        ORDER BY day ASC
        FORMAT JSON

-- builder:cloudflare-infra-breakdowns:cloudflareZoneBreakdownCoverageSQL:default
SELECT
          formatDateTime(min(metrics_sum.TimeUnix), '%Y-%m-%dT%H:%i:%S.%fZ') AS coverageStart,
          sum(metrics_sum.Value) AS attributedRequests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests.by_path'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        FORMAT JSON

-- builder:cloudflare-infra-breakdowns:cloudflareZoneBreakdownTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          if(metrics_sum.Attributes['url.path'] IN ('/api/v2/traces'), metrics_sum.Attributes['url.path'], 'other') AS key,
          sum(metrics_sum.Value) AS requests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests.by_path'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket, key
        ORDER BY bucket ASC, key ASC
        FORMAT JSON

-- builder:cloudflare-infra-breakdowns:cloudflareZoneBreakdownTotalsSQL:default
SELECT
          metrics_sum.Attributes['url.path'] AS key,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.requests.by_path') AS requests,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.errors.by_path') AS errors5xx,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.bytes.by_path') AS bytes
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName IN ('cloudflare.http.requests.by_path', 'cloudflare.http.errors.by_path', 'cloudflare.http.bytes.by_path')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY key
        ORDER BY requests DESC
        LIMIT 100
        FORMAT JSON

-- builder:cloudflare-infra-breakdowns:cloudflareZoneFacetsQuery:default
SELECT
          if(metrics_sum.Attributes['server.address'] != '', metrics_sum.Attributes['server.address'], metrics_sum.Attributes['http.host']) AS name,
          sum(metrics_sum.Value) AS count,
          'host' AS facetType
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND if(metrics_sum.Attributes['server.address'] != '', metrics_sum.Attributes['server.address'], metrics_sum.Attributes['http.host']) != ''
        GROUP BY name
        ORDER BY count DESC
        LIMIT 100
UNION ALL
SELECT
          metrics_sum.Attributes['cache.status'] AS name,
          sum(metrics_sum.Value) AS count,
          'cacheStatus' AS facetType
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['cache.status'] != ''
        GROUP BY name
        ORDER BY count DESC
        LIMIT 20
UNION ALL
SELECT
          metrics_sum.Attributes['http.status_class'] AS name,
          sum(metrics_sum.Value) AS count,
          'statusClass' AS facetType
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['http.status_class'] != ''
        GROUP BY name
        ORDER BY count DESC
        LIMIT 10
UNION ALL
SELECT
          metrics_sum.Attributes['url.path'] AS name,
          sum(metrics_sum.Value) AS count,
          'path' AS facetType
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests.by_path'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['url.path'] != ''
        GROUP BY name
        ORDER BY count DESC
        LIMIT 200
UNION ALL
SELECT
          metrics_sum.Attributes['geo.country_iso_code'] AS name,
          sum(metrics_sum.Value) AS count,
          'country' AS facetType
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests.by_country'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['geo.country_iso_code'] != ''
        GROUP BY name
        ORDER BY count DESC
        LIMIT 100
UNION ALL
SELECT
          metrics_sum.Attributes['http.request.method'] AS name,
          sum(metrics_sum.Value) AS count,
          'method' AS facetType
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests.by_client'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['http.request.method'] != ''
        GROUP BY name
        ORDER BY count DESC
        LIMIT 20
UNION ALL
SELECT
          metrics_sum.Attributes['network.protocol.version'] AS name,
          sum(metrics_sum.Value) AS count,
          'protocol' AS facetType
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests.by_client'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['network.protocol.version'] != ''
        GROUP BY name
        ORDER BY count DESC
        LIMIT 10
UNION ALL
SELECT
          metrics_sum.Attributes['cloudflare.device.type'] AS name,
          sum(metrics_sum.Value) AS count,
          'deviceType' AS facetType
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests.by_client'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.Attributes['cloudflare.device.type'] != ''
        GROUP BY name
        ORDER BY count DESC
        LIMIT 10
FORMAT JSON

-- builder:cloudflare-infra-extended:cloudflareDurableObjectCountersSQL:default
SELECT
          metrics_sum.ServiceName AS serviceName,
          metrics_sum.ResourceAttributes['cloudflare.account.id'] AS accountId,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.durable_object.requests') AS requests,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.durable_object.errors') AS errors
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('cloudflare.durable_object.requests', 'cloudflare.durable_object.errors')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName, accountId
        ORDER BY requests DESC
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-infra-extended:cloudflareQueueGaugesSQL:default
SELECT
          metrics_gauge.ServiceName AS serviceName,
          metrics_gauge.ResourceAttributes['cloudflare.account.id'] AS accountId,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, metrics_gauge.MetricName = 'cloudflare.queue.backlog.messages'), 0), 0) AS backlogMessages,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'cloudflare.queue.backlog.messages') AS backlogMessagesMax,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, metrics_gauge.MetricName = 'cloudflare.queue.backlog.bytes'), 0), 0) AS backlogBytes,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, metrics_gauge.MetricName = 'cloudflare.queue.consumer.concurrency'), 0), 0) AS consumerConcurrency
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('cloudflare.queue.backlog.messages', 'cloudflare.queue.backlog.bytes', 'cloudflare.queue.consumer.concurrency')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName, accountId
        ORDER BY backlogMessagesMax DESC
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-infra-extended:cloudflareZoneDnsBreakdownSQL:default
SELECT
          metrics_sum.Attributes['dns.query_name'] AS queryName,
          sum(metrics_sum.Value) AS queries,
          sumIf(metrics_sum.Value, metrics_sum.Attributes['dns.response_code'] = 'NXDOMAIN') AS nxdomain
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.dns.queries'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY queryName
        ORDER BY queries DESC
        LIMIT 25
        FORMAT JSON

-- builder:cloudflare-infra-extended:cloudflareZoneDnsTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          metrics_sum.Attributes['dns.response_code'] AS responseCode,
          sum(metrics_sum.Value) AS queries
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.dns.queries'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket, responseCode
        ORDER BY bucket ASC, responseCode ASC
        FORMAT JSON

-- builder:cloudflare-infra-extended:cloudflareZoneFirewallTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          metrics_sum.Attributes['firewall.action'] AS action,
          sum(metrics_sum.Value) AS events
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.firewall.events'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket, action
        ORDER BY bucket ASC, action ASC
        FORMAT JSON

-- builder:cloudflare-infra-extended:cloudflareZoneFirewallTopSQL:default
SELECT
          metrics_sum.Attributes['firewall.source'] AS source,
          metrics_sum.Attributes['firewall.action'] AS action,
          metrics_sum.Attributes['firewall.rule_id'] AS ruleId,
          if(metrics_sum.Attributes['server.address'] != '', metrics_sum.Attributes['server.address'], metrics_sum.Attributes['http.host']) AS host,
          sum(metrics_sum.Value) AS events
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.firewall.events'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY source, action, ruleId, host
        ORDER BY events DESC
        LIMIT 25
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareWorkerCountersSQL:default
SELECT
          metrics_sum.ServiceName AS serviceName,
          metrics_sum.ResourceAttributes['cloudflare.account.id'] AS accountId,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.worker.requests') AS requests,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.worker.errors') AS errors,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.worker.subrequests') AS subrequests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('cloudflare.worker.requests', 'cloudflare.worker.errors', 'cloudflare.worker.subrequests')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName, accountId
        ORDER BY requests DESC
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareWorkerDurableObjectTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.durable_object.requests') AS requests,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.durable_object.errors') AS errors
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName IN ('cloudflare.durable_object.requests', 'cloudflare.durable_object.errors')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket
        ORDER BY bucket ASC
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareWorkerLatencySQL:default
SELECT
          metrics_gauge.ServiceName AS serviceName,
          metrics_gauge.ResourceAttributes['cloudflare.account.id'] AS accountId,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.cpu_time' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS cpuP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.cpu_time' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS cpuP99Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.duration' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS durationP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.duration' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS durationP99Ms
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('cloudflare.worker.duration', 'cloudflare.worker.cpu_time')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName, accountId
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareWorkerLatencyTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_gauge.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.cpu_time' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS cpuP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.cpu_time' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS cpuP99Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.duration' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS durationP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.duration' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS durationP99Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.durable_object.wall_time' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS doWallP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.durable_object.wall_time' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS doWallP99Ms
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_gauge.MetricName IN ('cloudflare.worker.duration', 'cloudflare.worker.cpu_time', 'cloudflare.durable_object.wall_time')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket
        ORDER BY bucket ASC
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareWorkerOutcomeTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          metrics_sum.Attributes['worker.status'] AS status,
          sum(metrics_sum.Value) AS requests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.worker.requests'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket, status
        ORDER BY bucket ASC, status ASC
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneCacheTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          metrics_sum.Attributes['cache.status'] AS cacheStatus,
          sum(metrics_sum.Value) AS requests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket, cacheStatus
        ORDER BY bucket ASC, cacheStatus ASC
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneCountersSQL:default
SELECT
          metrics_sum.ServiceName AS serviceName,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.requests') AS requests,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '5xx')) AS errors5xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['cache.status'] IN ('hit', 'stale', 'revalidated', 'updating'))) AS cacheHits,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.bytes') AS bytes,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.visits') AS visits,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '2xx')) AS requests2xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '3xx')) AS requests3xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '4xx')) AS errors4xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['cache.status'] NOT IN ('', 'none', 'dynamic', 'bypass', 'unknown'))) AS cacheableRequests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('cloudflare.http.requests', 'cloudflare.http.bytes', 'cloudflare.http.visits')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName
        ORDER BY requests DESC
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneCountersSQL:filtered
SELECT
          metrics_sum.ServiceName AS serviceName,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.requests') AS requests,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '5xx')) AS errors5xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['cache.status'] IN ('hit', 'stale', 'revalidated', 'updating'))) AS cacheHits,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.bytes') AS bytes,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.visits') AS visits,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '2xx')) AS requests2xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '3xx')) AS requests3xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '4xx')) AS errors4xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['cache.status'] NOT IN ('', 'none', 'dynamic', 'bypass', 'unknown'))) AS cacheableRequests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('cloudflare.http.requests', 'cloudflare.http.bytes', 'cloudflare.http.visits')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND if(metrics_sum.Attributes['server.address'] != '', metrics_sum.Attributes['server.address'], metrics_sum.Attributes['http.host']) IN ('example.com')
          AND metrics_sum.Attributes['http.status_class'] IN ('5xx')
        GROUP BY serviceName
        ORDER BY requests DESC
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneLatencySQL:default
SELECT
          metrics_gauge.ServiceName AS serviceName,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.edge.ttfb' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS ttfbP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.edge.ttfb' AND metrics_gauge.Attributes['quantile'] = '0.95')), 0), 0) AS ttfbP95Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.edge.ttfb' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS ttfbP99Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.origin.duration' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS originP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.origin.duration' AND metrics_gauge.Attributes['quantile'] = '0.95')), 0), 0) AS originP95Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.origin.duration' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS originP99Ms
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('cloudflare.http.edge.ttfb', 'cloudflare.http.origin.duration')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneLatencyTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_gauge.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.edge.ttfb' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS ttfbP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.edge.ttfb' AND metrics_gauge.Attributes['quantile'] = '0.95')), 0), 0) AS ttfbP95Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.edge.ttfb' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS ttfbP99Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.origin.duration' AND metrics_gauge.Attributes['quantile'] = '0.5')), 0), 0) AS originP50Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.origin.duration' AND metrics_gauge.Attributes['quantile'] = '0.95')), 0), 0) AS originP95Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.http.origin.duration' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS originP99Ms
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_gauge.MetricName IN ('cloudflare.http.edge.ttfb', 'cloudflare.http.origin.duration')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket
        ORDER BY bucket ASC
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneStatusTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          metrics_sum.Attributes['http.status_class'] AS statusClass,
          sum(metrics_sum.Value) AS requests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY bucket, statusClass
        ORDER BY bucket ASC, statusClass ASC
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneStatusTimeseriesSQL:filtered
SELECT
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          metrics_sum.Attributes['http.status_class'] AS statusClass,
          sum(metrics_sum.Value) AS requests
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName = 'cloudflare-zone-example-com'
          AND metrics_sum.MetricName = 'cloudflare.http.requests'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND if(metrics_sum.Attributes['server.address'] != '', metrics_sum.Attributes['server.address'], metrics_sum.Attributes['http.host']) IN ('example.com')
          AND metrics_sum.Attributes['http.status_class'] IN ('5xx')
        GROUP BY bucket, statusClass
        ORDER BY bucket ASC, statusClass ASC
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneTimeseriesSQL:default
SELECT
          metrics_sum.ServiceName AS serviceName,
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.requests') AS requests,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '5xx')) AS errors5xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['cache.status'] IN ('hit', 'stale', 'revalidated', 'updating'))) AS cacheHits,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.bytes') AS bytes,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.visits') AS visits
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('cloudflare.http.requests', 'cloudflare.http.bytes', 'cloudflare.http.visits')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName, bucket
        ORDER BY serviceName ASC, bucket ASC
        FORMAT JSON

-- builder:cloudflare-infra:cloudflareZoneTimeseriesSQL:filtered
SELECT
          metrics_sum.ServiceName AS serviceName,
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.requests') AS requests,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['http.status_class'] = '5xx')) AS errors5xx,
          sumIf(metrics_sum.Value, (metrics_sum.MetricName = 'cloudflare.http.requests' AND metrics_sum.Attributes['cache.status'] IN ('hit', 'stale', 'revalidated', 'updating'))) AS cacheHits,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.bytes') AS bytes,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.http.visits') AS visits
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('cloudflare.http.requests', 'cloudflare.http.bytes', 'cloudflare.http.visits')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND if(metrics_sum.Attributes['server.address'] != '', metrics_sum.Attributes['server.address'], metrics_sum.Attributes['http.host']) IN ('example.com')
          AND metrics_sum.Attributes['http.status_class'] IN ('5xx')
        GROUP BY serviceName, bucket
        ORDER BY serviceName ASC, bucket ASC
        FORMAT JSON

-- builder:cloudflare-map:cloudflareServiceCountersSQL:default
SELECT
          metrics_sum.ServiceName AS serviceName,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.worker.requests') AS requests,
          sumIf(metrics_sum.Value, metrics_sum.MetricName = 'cloudflare.worker.errors') AS errorCount
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.ServiceName LIKE 'cloudflare-worker/%'
          AND metrics_sum.MetricName IN ('cloudflare.worker.requests', 'cloudflare.worker.errors')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName
        ORDER BY requests DESC
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-map:cloudflareServiceLatencySQL:default
SELECT
          metrics_gauge.ServiceName AS serviceName,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.duration' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS latencyP99Ms,
          ifNull(ifNotFinite(avgIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'cloudflare.worker.cpu_time' AND metrics_gauge.Attributes['quantile'] = '0.99')), 0), 0) AS cpuP99Ms
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.ServiceName LIKE 'cloudflare-worker/%'
          AND metrics_gauge.MetricName IN ('cloudflare.worker.duration', 'cloudflare.worker.cpu_time')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName
        LIMIT 500
        FORMAT JSON

-- builder:cloudflare-usage:cloudflareUsageQuery:default
SELECT
          metrics_sum.ServiceName AS serviceName,
          formatDateTime(toStartOfInterval(metrics_sum.TimeUnix, INTERVAL 3600 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          sum(metrics_sum.Value) AS requests,
          count() AS datapoints,
          formatDateTime(max(metrics_sum.TimeUnix), '%Y-%m-%dT%H:%i:%S.%fZ') AS lastTimeUnix
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('cloudflare.http.requests', 'cloudflare.worker.requests')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY serviceName, bucket
        ORDER BY serviceName ASC, bucket ASC
        FORMAT JSON

-- builder:cloudflare-usage:cloudflareUsageStatsQuery:default
SELECT
          sumIf(metrics_sum.Value, (metrics_sum.MetricName IN ('cloudflare.http.requests', 'cloudflare.worker.requests') AND metrics_sum.TimeUnix < '2026-01-02 10:30:00')) AS previousRequests,
          sumIf(metrics_sum.Value, ((metrics_sum.MetricName = 'cloudflare.firewall.events' AND metrics_sum.Attributes['firewall.action'] IN ('block', 'challenge', 'jschallenge', 'managed_challenge')) AND metrics_sum.TimeUnix >= '2026-01-02 10:30:00')) AS firewallBlockedEvents
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('cloudflare.http.requests', 'cloudflare.worker.requests', 'cloudflare.firewall.events')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
        FORMAT JSON

-- builder:gcp-infra:gcpCloudSqlDatabasesSQL:default
SELECT
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName = 'gcp.cloud_sql.postgresql.connection.count'
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'gcp/cloudsql_database'
          AND metrics_gauge.ResourceAttributes['gcp.resource.labels.database_id'] = 'acme-prod:orders-db'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'acme-prod'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'us-central1'
          AND metrics_gauge.Attributes['gcp.metric.labels.database'] != ''
        GROUP BY database
        ORDER BY database ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpCloudSqlTopQueriesSQL:default
SELECT
          polls.hash AS queryHash,
          anyIf(polls.statement, polls.statement != '') AS statement,
          sum(polls.callCount) AS calls,
          sum(polls.executionTime) AS executionSeconds,
          sum(polls.lockTime) AS lockSeconds,
          sum(polls.ioTime) AS ioSeconds,
          sum(polls.rowCount) AS rowCount,
          ifNull(ifNotFinite(sum(polls.p50 * polls.callCount) / sum(polls.callCount), 0), 0) AS p50Seconds,
          ifNull(ifNotFinite(sum(polls.p95 * polls.callCount) / sum(polls.callCount), 0), 0) AS p95Seconds
        FROM (SELECT
          points.hash AS hash,
          points.t AS t,
          anyIf(points.statement, points.statement != '') AS statement,
          sumIf(points.value, points.metric = 'gcp.cloud_sql.query.statement.calls') AS callCount,
          sumIf(points.value, points.metric = 'gcp.cloud_sql.query.statement.execution.time') AS executionTime,
          sumIf(points.value, points.metric = 'gcp.cloud_sql.query.statement.lock.time') AS lockTime,
          sumIf(points.value, points.metric = 'gcp.cloud_sql.query.statement.io.time') AS ioTime,
          sumIf(points.value, points.metric = 'gcp.cloud_sql.query.statement.rows') AS rowCount,
          maxIf(points.value, (points.metric = 'gcp.cloud_sql.query.statement.duration' AND points.quantile = '0.5')) AS p50,
          maxIf(points.value, (points.metric = 'gcp.cloud_sql.query.statement.duration' AND points.quantile = '0.95')) AS p95
        FROM (
SELECT
          metrics_sum.Attributes['gcp.metric.labels.query_hash'] AS hash,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Attributes['quantile'] AS quantile,
          metrics_sum.Attributes['db.query.text'] AS statement,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_sql.query.statement.calls', 'gcp.cloud_sql.query.statement.execution.time', 'gcp.cloud_sql.query.statement.lock.time', 'gcp.cloud_sql.query.statement.io.time', 'gcp.cloud_sql.query.statement.rows')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'gcp/cloudsql_database'
          AND metrics_sum.ResourceAttributes['gcp.resource.labels.database_id'] = 'acme-prod:orders-db'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'acme-prod'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'us-central1'
UNION ALL
SELECT
          metrics_gauge.Attributes['gcp.metric.labels.query_hash'] AS hash,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Attributes['quantile'] AS quantile,
          metrics_gauge.Attributes['db.query.text'] AS statement,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.cloud_sql.query.statement.duration')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'gcp/cloudsql_database'
          AND metrics_gauge.ResourceAttributes['gcp.resource.labels.database_id'] = 'acme-prod:orders-db'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'acme-prod'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'us-central1'
) AS points
        GROUP BY hash, t) AS polls
        GROUP BY queryHash
        ORDER BY executionSeconds DESC, queryHash ASC
        LIMIT 25
        FORMAT JSON

-- builder:gcp-infra:gcpInfraMetricsSQL:cloudFunctions
SELECT
          points.keys AS keys,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['service.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.status'], metrics_sum.Attributes['gcp.metric.labels.state'], metrics_sum.Attributes['network.io.direction']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_functions.executions', 'gcp.cloud_functions.network.io')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['service.name'], metrics_gauge.ResourceAttributes['cloud.account.id'], metrics_gauge.ResourceAttributes['cloud.region']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.status'], metrics_gauge.Attributes['gcp.metric.labels.state'], metrics_gauge.Attributes['network.io.direction']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.cloud_functions.execution.duration', 'gcp.cloud_functions.instance.count', 'gcp.cloud_functions.memory.usage')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, metric, label
        ORDER BY keys ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraMetricsSQL:cloudRun
SELECT
          points.keys AS keys,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['service.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.response_code_class'], metrics_sum.Attributes['gcp.metric.labels.state']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_run.requests', 'gcp.cloud_run.container.billable_time')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['service.name'], metrics_gauge.ResourceAttributes['cloud.account.id'], metrics_gauge.ResourceAttributes['cloud.region']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.response_code_class'], metrics_gauge.Attributes['gcp.metric.labels.state']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.cloud_run.request.duration', 'gcp.cloud_run.container.instance.count', 'gcp.cloud_run.container.cpu.utilization', 'gcp.cloud_run.container.memory.utilization', 'gcp.cloud_run.container.request.max_concurrency')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, metric, label
        ORDER BY keys ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraMetricsSQL:cloudSql
SELECT
          points.keys AS keys,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['gcp.resource.labels.database_id'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['disk.io.direction'], metrics_sum.Attributes['gcp.metric.labels.state'], metrics_sum.Attributes['gcp.metric.labels.source']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_sql.disk.operations', 'gcp.cloud_sql.postgresql.deadlocks', 'gcp.cloud_sql.postgresql.block_reads', 'gcp.cloud_sql.postgresql.temp_file.io', 'gcp.cloud_sql.mysql.slow_queries', 'gcp.cloud_sql.queries', 'gcp.cloud_sql.query.execution.time', 'gcp.cloud_sql.query.io.time', 'gcp.cloud_sql.query.lock.time')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['gcp.resource.labels.database_id'], metrics_gauge.ResourceAttributes['cloud.account.id'], metrics_gauge.ResourceAttributes['cloud.region']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['disk.io.direction'], metrics_gauge.Attributes['gcp.metric.labels.state'], metrics_gauge.Attributes['gcp.metric.labels.source']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.cloud_sql.cpu.utilization', 'gcp.cloud_sql.memory.utilization', 'gcp.cloud_sql.disk.utilization', 'gcp.cloud_sql.connection.count', 'gcp.cloud_sql.replication.lag', 'gcp.cloud_sql.memory.usage', 'gcp.cloud_sql.disk.usage', 'gcp.cloud_sql.disk.limit', 'gcp.cloud_sql.postgresql.connection.count', 'gcp.cloud_sql.postgresql.transaction_id.utilization', 'gcp.cloud_sql.query.duration')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, metric, label
        ORDER BY keys ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraMetricsSQL:computeEngine
SELECT
          points.keys AS keys,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['host.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.availability_zone']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['network.io.direction'], metrics_sum.Attributes['disk.io.direction']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.gce.network.io', 'gcp.gce.disk.io')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['host.name'], metrics_gauge.ResourceAttributes['cloud.account.id'], metrics_gauge.ResourceAttributes['cloud.availability_zone']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['network.io.direction'], metrics_gauge.Attributes['disk.io.direction']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.gce.cpu.utilization', 'gcp.gce.memory.usage')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, metric, label
        ORDER BY keys ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraMetricsSQL:gke
SELECT
          points.keys AS keys,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['k8s.container.name'], metrics_sum.ResourceAttributes['k8s.namespace.name'], metrics_sum.ResourceAttributes['k8s.cluster.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['gcp.resource.labels.location']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.memory_type']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.gke.container.cpu.time', 'gcp.gke.container.restarts')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['k8s.container.name'], metrics_gauge.ResourceAttributes['k8s.namespace.name'], metrics_gauge.ResourceAttributes['k8s.cluster.name'], metrics_gauge.ResourceAttributes['cloud.account.id'], metrics_gauge.ResourceAttributes['gcp.resource.labels.location']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.memory_type']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.gke.container.cpu.limit.utilization', 'gcp.gke.container.memory.usage', 'gcp.gke.container.memory.limit.utilization')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, metric, label
        ORDER BY keys ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraMetricsSQL:loadBalancing
SELECT
          points.keys AS keys,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['gcp.resource.labels.url_map_name'], metrics_sum.ResourceAttributes['gcp.resource.labels.backend_target_name'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.response_code_class'], metrics_sum.Attributes['network.io.direction']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.load_balancing.requests', 'gcp.load_balancing.backend.requests', 'gcp.load_balancing.network.io')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['gcp.resource.labels.url_map_name'], metrics_gauge.ResourceAttributes['gcp.resource.labels.backend_target_name'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.response_code_class'], metrics_gauge.Attributes['network.io.direction']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.load_balancing.request.duration', 'gcp.load_balancing.backend.request.duration')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, metric, label
        ORDER BY keys ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraMetricsSQL:pubsub
SELECT
          points.keys AS keys,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['gcp.resource.labels.subscription_id'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.response_class']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.pubsub.subscription.sent_messages', 'gcp.pubsub.subscription.acked_messages', 'gcp.pubsub.subscription.push_requests', 'gcp.pubsub.subscription.dead_lettered_messages')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['gcp.resource.labels.subscription_id'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.response_class']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.pubsub.subscription.undelivered_messages', 'gcp.pubsub.subscription.oldest_unacked_message.age')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, metric, label
        ORDER BY keys ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraPresenceSQL:default
SELECT
          metric_catalog.MetricName AS metric
        FROM metric_catalog
        WHERE metric_catalog.OrgId = 'org_sql_catalog'
          AND metric_catalog.MetricName IN ('gcp.cloud_run.requests', 'gcp.cloud_run.request.duration', 'gcp.cloud_run.container.instance.count', 'gcp.cloud_run.container.cpu.utilization', 'gcp.cloud_run.container.memory.utilization', 'gcp.cloud_run.container.request.max_concurrency', 'gcp.cloud_run.container.billable_time', 'gcp.cloud_functions.executions', 'gcp.cloud_functions.execution.duration', 'gcp.cloud_functions.instance.count', 'gcp.cloud_functions.memory.usage', 'gcp.cloud_functions.network.io', 'gcp.gke.container.cpu.time', 'gcp.gke.container.cpu.limit.utilization', 'gcp.gke.container.memory.usage', 'gcp.gke.container.memory.limit.utilization', 'gcp.gke.container.restarts', 'gcp.gce.cpu.utilization', 'gcp.gce.memory.usage', 'gcp.gce.network.io', 'gcp.gce.disk.io', 'gcp.cloud_sql.cpu.utilization', 'gcp.cloud_sql.memory.utilization', 'gcp.cloud_sql.disk.utilization', 'gcp.cloud_sql.connection.count', 'gcp.cloud_sql.disk.operations', 'gcp.cloud_sql.replication.lag', 'gcp.cloud_sql.memory.usage', 'gcp.cloud_sql.disk.usage', 'gcp.cloud_sql.disk.limit', 'gcp.cloud_sql.postgresql.connection.count', 'gcp.cloud_sql.postgresql.deadlocks', 'gcp.cloud_sql.postgresql.transaction_id.utilization', 'gcp.cloud_sql.postgresql.block_reads', 'gcp.cloud_sql.postgresql.temp_file.io', 'gcp.cloud_sql.mysql.slow_queries', 'gcp.cloud_sql.query.duration', 'gcp.cloud_sql.queries', 'gcp.cloud_sql.query.execution.time', 'gcp.cloud_sql.query.io.time', 'gcp.cloud_sql.query.lock.time', 'gcp.pubsub.subscription.undelivered_messages', 'gcp.pubsub.subscription.oldest_unacked_message.age', 'gcp.pubsub.subscription.sent_messages', 'gcp.pubsub.subscription.acked_messages', 'gcp.pubsub.subscription.push_requests', 'gcp.pubsub.subscription.dead_lettered_messages', 'gcp.load_balancing.requests', 'gcp.load_balancing.request.duration', 'gcp.load_balancing.backend.request.duration', 'gcp.load_balancing.backend.requests', 'gcp.load_balancing.network.io')
          AND metric_catalog.Hour >= toStartOfInterval(toDateTime('2026-01-01 10:30:00'), INTERVAL 3600 SECOND)
          AND metric_catalog.Hour <= '2026-01-03 14:15:00'
        GROUP BY metric
        FORMAT JSON

-- builder:gcp-infra:gcpInfraSparklinesSQL:cloudFunctions
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['service.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_functions.executions')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['service.name'], metrics_gauge.ResourceAttributes['cloud.account.id'], metrics_gauge.ResourceAttributes['cloud.region']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraSparklinesSQL:cloudRun
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['service.name'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_run.requests')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['service.name'], metrics_gauge.ResourceAttributes['cloud.account.id'], metrics_gauge.ResourceAttributes['cloud.region']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraSparklinesSQL:cloudSql
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['gcp.resource.labels.database_id'], metrics_sum.ResourceAttributes['cloud.account.id'], metrics_sum.ResourceAttributes['cloud.region']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_sql.queries')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['gcp.resource.labels.database_id'], metrics_gauge.ResourceAttributes['cloud.account.id'], metrics_gauge.ResourceAttributes['cloud.region']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraSparklinesSQL:pubsub
SELECT
          points.keys AS keys,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          sum(points.value) AS total,
          count() AS samples
        FROM (
SELECT
          [metrics_sum.ResourceAttributes['gcp.resource.labels.subscription_id'], metrics_sum.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.pubsub.subscription.sent_messages')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
UNION ALL
SELECT
          [metrics_gauge.ResourceAttributes['gcp.resource.labels.subscription_id'], metrics_gauge.ResourceAttributes['cloud.account.id']] AS keys,
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.pubsub.subscription.undelivered_messages')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
) AS points
        GROUP BY keys, bucket, metric
        ORDER BY keys ASC, bucket ASC, metric ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraTimeseriesSQL:cloudFunctions
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.status'], metrics_sum.Attributes['gcp.metric.labels.state'], metrics_sum.Attributes['network.io.direction']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_functions.executions', 'gcp.cloud_functions.network.io')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'function'
          AND metrics_sum.ResourceAttributes['service.name'] = 'function'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'region'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.status'], metrics_gauge.Attributes['gcp.metric.labels.state'], metrics_gauge.Attributes['network.io.direction']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.cloud_functions.execution.duration', 'gcp.cloud_functions.instance.count', 'gcp.cloud_functions.memory.usage')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'function'
          AND metrics_gauge.ResourceAttributes['service.name'] = 'function'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'region'
) AS points
        GROUP BY bucket, metric, label
        ORDER BY bucket ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraTimeseriesSQL:cloudRun
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.response_code_class'], metrics_sum.Attributes['gcp.metric.labels.state']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_run.requests', 'gcp.cloud_run.container.billable_time')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'service'
          AND metrics_sum.ResourceAttributes['service.name'] = 'service'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'region'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.response_code_class'], metrics_gauge.Attributes['gcp.metric.labels.state']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.cloud_run.request.duration', 'gcp.cloud_run.container.instance.count', 'gcp.cloud_run.container.cpu.utilization', 'gcp.cloud_run.container.memory.utilization', 'gcp.cloud_run.container.request.max_concurrency')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'service'
          AND metrics_gauge.ResourceAttributes['service.name'] = 'service'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'region'
) AS points
        GROUP BY bucket, metric, label
        ORDER BY bucket ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraTimeseriesSQL:cloudSql
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['disk.io.direction'], metrics_sum.Attributes['gcp.metric.labels.state'], metrics_sum.Attributes['gcp.metric.labels.source']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.cloud_sql.disk.operations', 'gcp.cloud_sql.postgresql.deadlocks', 'gcp.cloud_sql.postgresql.block_reads', 'gcp.cloud_sql.postgresql.temp_file.io', 'gcp.cloud_sql.mysql.slow_queries', 'gcp.cloud_sql.queries', 'gcp.cloud_sql.query.execution.time', 'gcp.cloud_sql.query.io.time', 'gcp.cloud_sql.query.lock.time')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'gcp/cloudsql_database'
          AND metrics_sum.ResourceAttributes['gcp.resource.labels.database_id'] = 'instance'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_sum.ResourceAttributes['cloud.region'] = 'region'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['disk.io.direction'], metrics_gauge.Attributes['gcp.metric.labels.state'], metrics_gauge.Attributes['gcp.metric.labels.source']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.cloud_sql.cpu.utilization', 'gcp.cloud_sql.memory.utilization', 'gcp.cloud_sql.disk.utilization', 'gcp.cloud_sql.connection.count', 'gcp.cloud_sql.replication.lag', 'gcp.cloud_sql.memory.usage', 'gcp.cloud_sql.disk.usage', 'gcp.cloud_sql.disk.limit', 'gcp.cloud_sql.postgresql.connection.count', 'gcp.cloud_sql.postgresql.transaction_id.utilization', 'gcp.cloud_sql.query.duration')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'gcp/cloudsql_database'
          AND metrics_gauge.ResourceAttributes['gcp.resource.labels.database_id'] = 'instance'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_gauge.ResourceAttributes['cloud.region'] = 'region'
) AS points
        GROUP BY bucket, metric, label
        ORDER BY bucket ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraTimeseriesSQL:computeEngine
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['network.io.direction'], metrics_sum.Attributes['disk.io.direction']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.gce.network.io', 'gcp.gce.disk.io')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'instance'
          AND metrics_sum.ResourceAttributes['host.name'] = 'instance'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_sum.ResourceAttributes['cloud.availability_zone'] = 'zone'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['network.io.direction'], metrics_gauge.Attributes['disk.io.direction']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.gce.cpu.utilization', 'gcp.gce.memory.usage')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'instance'
          AND metrics_gauge.ResourceAttributes['host.name'] = 'instance'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_gauge.ResourceAttributes['cloud.availability_zone'] = 'zone'
) AS points
        GROUP BY bucket, metric, label
        ORDER BY bucket ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraTimeseriesSQL:gke
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.memory_type']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.gke.container.cpu.time', 'gcp.gke.container.restarts')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'container'
          AND metrics_sum.ResourceAttributes['k8s.container.name'] = 'container'
          AND metrics_sum.ResourceAttributes['k8s.namespace.name'] = 'namespace'
          AND metrics_sum.ResourceAttributes['k8s.cluster.name'] = 'cluster'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_sum.ResourceAttributes['gcp.resource.labels.location'] = 'location'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.memory_type']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.gke.container.cpu.limit.utilization', 'gcp.gke.container.memory.usage', 'gcp.gke.container.memory.limit.utilization')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'container'
          AND metrics_gauge.ResourceAttributes['k8s.container.name'] = 'container'
          AND metrics_gauge.ResourceAttributes['k8s.namespace.name'] = 'namespace'
          AND metrics_gauge.ResourceAttributes['k8s.cluster.name'] = 'cluster'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_gauge.ResourceAttributes['gcp.resource.labels.location'] = 'location'
) AS points
        GROUP BY bucket, metric, label
        ORDER BY bucket ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraTimeseriesSQL:gkeNodes
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.memory_type']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND 1 = 0
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'gcp/k8s_node'
          AND metrics_sum.ResourceAttributes['k8s.cluster.name'] = 'cluster'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_sum.ResourceAttributes['gcp.resource.labels.location'] = 'location'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.memory_type']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.gke.node.cpu.allocatable.utilization', 'gcp.gke.node.memory.allocatable.utilization')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'gcp/k8s_node'
          AND metrics_gauge.ResourceAttributes['k8s.cluster.name'] = 'cluster'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'project'
          AND metrics_gauge.ResourceAttributes['gcp.resource.labels.location'] = 'location'
) AS points
        GROUP BY bucket, metric, label
        ORDER BY bucket ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraTimeseriesSQL:loadBalancing
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.response_code_class'], metrics_sum.Attributes['network.io.direction']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.load_balancing.requests', 'gcp.load_balancing.backend.requests', 'gcp.load_balancing.network.io')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'gcp/https_lb_rule'
          AND metrics_sum.ResourceAttributes['gcp.resource.labels.url_map_name'] = 'url map'
          AND metrics_sum.ResourceAttributes['gcp.resource.labels.backend_target_name'] = 'backend'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'project'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.response_code_class'], metrics_gauge.Attributes['network.io.direction']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.load_balancing.request.duration', 'gcp.load_balancing.backend.request.duration')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'gcp/https_lb_rule'
          AND metrics_gauge.ResourceAttributes['gcp.resource.labels.url_map_name'] = 'url map'
          AND metrics_gauge.ResourceAttributes['gcp.resource.labels.backend_target_name'] = 'backend'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'project'
) AS points
        GROUP BY bucket, metric, label
        ORDER BY bucket ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:gcp-infra:gcpInfraTimeseriesSQL:pubsub
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          points.metric AS metric,
          points.label AS label,
          sum(points.value) AS total,
          countIf(points.database = '') + uniqIf(points.t, points.database != '') AS samples
        FROM (
SELECT
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metric,
          arrayStringConcat([metrics_sum.Attributes['quantile'], metrics_sum.Attributes['gcp.metric.labels.response_class']], '') AS label,
          metrics_sum.Attributes['gcp.metric.labels.database'] AS database,
          metrics_sum.Value AS value
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('gcp.pubsub.subscription.sent_messages', 'gcp.pubsub.subscription.acked_messages', 'gcp.pubsub.subscription.push_requests', 'gcp.pubsub.subscription.dead_lettered_messages')
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_sum.ServiceName = 'gcp/pubsub_subscription'
          AND metrics_sum.ResourceAttributes['gcp.resource.labels.subscription_id'] = 'subscription'
          AND metrics_sum.ResourceAttributes['cloud.account.id'] = 'project'
UNION ALL
SELECT
          metrics_gauge.TimeUnix AS t,
          metrics_gauge.MetricName AS metric,
          arrayStringConcat([metrics_gauge.Attributes['quantile'], metrics_gauge.Attributes['gcp.metric.labels.response_class']], '') AS label,
          metrics_gauge.Attributes['gcp.metric.labels.database'] AS database,
          metrics_gauge.Value AS value
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('gcp.pubsub.subscription.undelivered_messages', 'gcp.pubsub.subscription.oldest_unacked_message.age')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
          AND metrics_gauge.ServiceName = 'gcp/pubsub_subscription'
          AND metrics_gauge.ResourceAttributes['gcp.resource.labels.subscription_id'] = 'subscription'
          AND metrics_gauge.ResourceAttributes['cloud.account.id'] = 'project'
) AS points
        GROUP BY bucket, metric, label
        ORDER BY bucket ASC, metric ASC, label ASC
        LIMIT 10000
        FORMAT JSON

-- builder:internal:dbStatementSamplesQuery:default
SELECT
          coalesce(nullIf(traces.SpanAttributes['db.query.fingerprint'], ''), traces.SpanAttributes['db.statement.fingerprint']) AS fingerprint,
          any(traces.SpanAttributes['query.context']) AS context,
          any(traces.SpanAttributes['query.profile']) AS profile,
          any(coalesce(nullIf(traces.SpanAttributes['db.query.text'], ''), traces.SpanAttributes['db.statement'])) AS sampleSql,
          count() AS sampleCount,
          ifNull(ifNotFinite(quantile(0.5)(traces.Duration) / 1000000, 0), 0) AS p50DurationMs,
          ifNull(ifNotFinite(quantile(0.95)(traces.Duration) / 1000000, 0), 0) AS p95DurationMs,
          ifNull(ifNotFinite(quantile(0.99)(traces.Duration) / 1000000, 0), 0) AS p99DurationMs,
          max(traces.Duration) / 1000000 AS maxDurationMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.SpanName = 'WarehouseQueryService.executeSql'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND coalesce(nullIf(traces.SpanAttributes['db.query.fingerprint'], ''), traces.SpanAttributes['db.statement.fingerprint']) != ''
        GROUP BY fingerprint
        ORDER BY p95DurationMs DESC
        LIMIT 25
        FORMAT JSON

-- builder:planetscale-infra:planetscaleBranchInfraTimeseriesSQL:default
SELECT
          branchBuckets.bucket AS bucket,
          ifNull(ifNotFinite(sum(branchBuckets.connectionsAvg), 0), 0) AS connectionsAvg,
          max(branchBuckets.cpuMax) AS cpuMaxPercent,
          max(branchBuckets.memMax) AS memMaxPercent,
          max(branchBuckets.lagMax) AS replicaLagMaxSeconds,
          max(branchBuckets.storageUsedPercent) AS storageUsedPercent,
          sum(branchBuckets.storagePts) AS storageSamples,
          ifNull(ifNotFinite(sum(branchBuckets.capacityAvg), 0), 0) AS storageCapacityBytes,
          ifNull(ifNotFinite(sum(branchBuckets.usedAvg), 0), 0) AS storageUsedBytes,
          ifNull(ifNotFinite(sum(branchBuckets.walAvg), 0), 0) AS walBytes,
          sum(branchBuckets.walPts) AS walSamples,
          ifNull(ifNotFinite(sum(branchBuckets.queriesAvg), 0), 0) AS queries,
          ifNull(ifNotFinite(sum(branchBuckets.queryErrorsAvg), 0), 0) AS queryErrors,
          ifNull(ifNotFinite(sum(branchBuckets.rowsReadAvg), 0), 0) AS rowsRead,
          ifNull(ifNotFinite(sum(branchBuckets.rowsWrittenAvg), 0), 0) AS rowsWritten,
          sum(branchBuckets.queriesPts) AS queriesSamples,
          sum(branchBuckets.queryErrorsPts) AS queryErrorsSamples,
          sum(branchBuckets.rowsReadPts) AS rowsReadSamples,
          sum(branchBuckets.rowsWrittenPts) AS rowsWrittenSamples,
          sum(branchBuckets.latencyP50Pts) AS latencyP50Samples,
          sum(branchBuckets.latencyP95Pts) AS latencyP95Samples,
          sum(branchBuckets.latencyP99Pts) AS latencyP99Samples,
          ifNull(ifNotFinite(max(branchBuckets.latencyP50), 0), 0) AS latencyP50Ms,
          ifNull(ifNotFinite(max(branchBuckets.latencyP95), 0), 0) AS latencyP95Ms,
          ifNull(ifNotFinite(max(branchBuckets.latencyP99), 0), 0) AS latencyP99Ms,
          sum(branchBuckets.iopsPts) AS iopsSamples,
          sum(branchBuckets.rssPts) AS rssSamples,
          sum(branchBuckets.cachePts) AS cacheSamples,
          ifNull(ifNotFinite(sum(branchBuckets.iopsAvg), 0), 0) AS iops,
          ifNull(ifNotFinite(sum(branchBuckets.memRssAvg), 0), 0) AS memRssBytes,
          ifNull(ifNotFinite(sum(branchBuckets.memCacheAvg), 0), 0) AS memCacheBytes,
          sum(branchBuckets.clusterPts) AS clusterSamples,
          argMax(branchBuckets.clusterCpuPts, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterCpuSamples,
          argMax(branchBuckets.clusterRamPts, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterRamSamples,
          argMax(branchBuckets.clusterCpu, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterCpuCores,
          argMax(branchBuckets.clusterRam, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterRamBytes,
          argMax(branchBuckets.clusterSku, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterName
        FROM (SELECT
          points.branch AS branch,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          ifNull(ifNotFinite(avgIf(points.totalConnections, points.connectionsN > 0), 0), 0) AS connectionsAvg,
          max(points.cpuMax) AS cpuMax,
          max(points.memMax) AS memMax,
          max(points.lagMax) AS lagMax,
          maxIf(100 - (points.availableBytes / points.capacityBytes * 100), (points.availableN > 0 AND points.capacityBytes > 0)) AS storageUsedPercent,
          countIf(points.availableN > 0) AS storagePts,
          ifNull(ifNotFinite(avgIf(points.capacityTotal, (points.availableN > 0 AND points.capacityTotal > 0)), 0), 0) AS capacityAvg,
          ifNull(ifNotFinite(avgIf(points.capacityTotal - points.availableTotal, (points.availableN > 0 AND points.capacityTotal > 0)), 0), 0) AS usedAvg,
          ifNull(ifNotFinite(avgIf(points.walAt, points.walN > 0), 0), 0) AS walAvg,
          countIf(points.walN > 0) AS walPts,
          ifNull(ifNotFinite(avgIf(points.queriesAt, points.queriesN > 0), 0), 0) AS queriesAvg,
          ifNull(ifNotFinite(avgIf(points.queryErrorsAt, points.queryErrorsN > 0), 0), 0) AS queryErrorsAvg,
          ifNull(ifNotFinite(avgIf(points.rowsReadAt, points.rowsReadN > 0), 0), 0) AS rowsReadAvg,
          ifNull(ifNotFinite(avgIf(points.rowsWrittenAt, points.rowsWrittenN > 0), 0), 0) AS rowsWrittenAvg,
          countIf(points.queriesN > 0) AS queriesPts,
          countIf(points.queryErrorsN > 0) AS queryErrorsPts,
          countIf(points.rowsReadN > 0) AS rowsReadPts,
          countIf(points.rowsWrittenN > 0) AS rowsWrittenPts,
          maxIf(points.latencyP50, points.latencyP50N > 0) AS latencyP50,
          maxIf(points.latencyP95, points.latencyP95N > 0) AS latencyP95,
          maxIf(points.latencyP99, points.latencyP99N > 0) AS latencyP99,
          countIf(points.latencyP50N > 0) AS latencyP50Pts,
          countIf(points.latencyP95N > 0) AS latencyP95Pts,
          countIf(points.latencyP99N > 0) AS latencyP99Pts,
          ifNull(ifNotFinite(avgIf(points.iopsAt, points.iopsN > 0), 0), 0) AS iopsAvg,
          countIf(points.iopsN > 0) AS iopsPts,
          ifNull(ifNotFinite(avgIf(points.memRss, points.rssN > 0), 0), 0) AS memRssAvg,
          ifNull(ifNotFinite(avgIf(points.memCache, points.cacheN > 0), 0), 0) AS memCacheAvg,
          countIf(points.rssN > 0) AS rssPts,
          countIf(points.cacheN > 0) AS cachePts,
          maxIf(points.clusterCpuAt, points.clusterCpuN > 0) AS clusterCpu,
          maxIf(points.clusterRamAt, points.clusterRamN > 0) AS clusterRam,
          anyIf(points.clusterSkuAt, (points.clusterCpuN > 0 OR points.clusterRamN > 0)) AS clusterSku,
          countIf((points.clusterCpuN > 0 OR points.clusterRamN > 0)) AS clusterPts,
          countIf(points.clusterCpuN > 0) AS clusterCpuPts,
          countIf(points.clusterRamN > 0) AS clusterRamPts
        FROM (SELECT
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) AS branch,
          metrics_gauge.TimeUnix AS t,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_edge_active_connections', 'planetscale_edge_postgres_active_connections', 'planetscale_api_connections')) AS totalConnections,
          countIf(metrics_gauge.MetricName IN ('planetscale_edge_active_connections', 'planetscale_edge_postgres_active_connections', 'planetscale_api_connections')) AS connectionsN,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_pods_cpu_util_percentages', 'planetscale_vtgate_cpu_util_percentages')) AS cpuMax,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_pods_mem_util_percentages', 'planetscale_vtgate_mem_util_percentages')) AS memMax,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_mysql_replica_lag_seconds', 'planetscale_vttablet_replication_lag', 'planetscale_postgres_replica_lag_seconds')) AS lagMax,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_capacity_bytes')) AS capacityBytes,
          minIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS availableBytes,
          countIf(metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS availableN,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_capacity_bytes')) AS capacityTotal,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS availableTotal,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_postgres_wal_size_bytes')) AS walAt,
          countIf(metrics_gauge.MetricName IN ('planetscale_postgres_wal_size_bytes')) AS walN,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_queries') AS queriesAt,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_query_errors') AS queryErrorsAt,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_rows_read') AS rowsReadAt,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_rows_written') AS rowsWrittenAt,
          countIf(metrics_gauge.MetricName = 'planetscale_api_queries') AS queriesN,
          countIf(metrics_gauge.MetricName = 'planetscale_api_query_errors') AS queryErrorsN,
          countIf(metrics_gauge.MetricName = 'planetscale_api_rows_read') AS rowsReadN,
          countIf(metrics_gauge.MetricName = 'planetscale_api_rows_written') AS rowsWrittenN,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_latency_p50_ms') AS latencyP50,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_latency_p95_ms') AS latencyP95,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_latency_p99_ms') AS latencyP99,
          countIf(metrics_gauge.MetricName = 'planetscale_api_latency_p50_ms') AS latencyP50N,
          countIf(metrics_gauge.MetricName = 'planetscale_api_latency_p95_ms') AS latencyP95N,
          countIf(metrics_gauge.MetricName = 'planetscale_api_latency_p99_ms') AS latencyP99N,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_pods_iops_total') AS iopsAt,
          countIf(metrics_gauge.MetricName = 'planetscale_pods_iops_total') AS iopsN,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_primary_memory_rss_bytes') AS memRss,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_primary_memory_active_cache_bytes') AS memCache,
          countIf(metrics_gauge.MetricName = 'planetscale_primary_memory_rss_bytes') AS rssN,
          countIf(metrics_gauge.MetricName = 'planetscale_primary_memory_active_cache_bytes') AS cacheN,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_cluster_cpu_cores') AS clusterCpuAt,
          countIf(metrics_gauge.MetricName = 'planetscale_cluster_cpu_cores') AS clusterCpuN,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_cluster_ram_bytes') AS clusterRamAt,
          countIf(metrics_gauge.MetricName = 'planetscale_cluster_ram_bytes') AS clusterRamN,
          anyIf(metrics_gauge.Attributes['planetscale_cluster_name'], metrics_gauge.MetricName IN ('planetscale_cluster_cpu_cores', 'planetscale_cluster_ram_bytes')) AS clusterSkuAt
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('planetscale_edge_active_connections', 'planetscale_edge_postgres_active_connections', 'planetscale_api_connections', 'planetscale_pods_cpu_util_percentages', 'planetscale_vtgate_cpu_util_percentages', 'planetscale_pods_mem_util_percentages', 'planetscale_vtgate_mem_util_percentages', 'planetscale_mysql_replica_lag_seconds', 'planetscale_vttablet_replication_lag', 'planetscale_postgres_replica_lag_seconds', 'planetscale_volume_capacity_bytes', 'planetscale_volume_available_bytes', 'planetscale_postgres_wal_size_bytes', 'planetscale_api_queries', 'planetscale_api_query_errors', 'planetscale_api_rows_read', 'planetscale_api_rows_written', 'planetscale_api_latency_p50_ms', 'planetscale_api_latency_p95_ms', 'planetscale_api_latency_p99_ms', 'planetscale_pods_iops_total', 'planetscale_primary_memory_rss_bytes', 'planetscale_primary_memory_active_cache_bytes', 'planetscale_cluster_cpu_cores', 'planetscale_cluster_ram_bytes')
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'maple-prd'
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) = 'main'
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY t, branch) AS points
        GROUP BY branch, bucket) AS branchBuckets
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:planetscale-infra:planetscaleInfraTimeseriesSQL:default
SELECT
          branchBuckets.bucket AS bucket,
          ifNull(ifNotFinite(sum(branchBuckets.connectionsAvg), 0), 0) AS connectionsAvg,
          max(branchBuckets.cpuMax) AS cpuMaxPercent,
          max(branchBuckets.memMax) AS memMaxPercent,
          max(branchBuckets.lagMax) AS replicaLagMaxSeconds,
          max(branchBuckets.storageUsedPercent) AS storageUsedPercent,
          sum(branchBuckets.storagePts) AS storageSamples,
          ifNull(ifNotFinite(sum(branchBuckets.capacityAvg), 0), 0) AS storageCapacityBytes,
          ifNull(ifNotFinite(sum(branchBuckets.usedAvg), 0), 0) AS storageUsedBytes,
          ifNull(ifNotFinite(sum(branchBuckets.walAvg), 0), 0) AS walBytes,
          sum(branchBuckets.walPts) AS walSamples,
          ifNull(ifNotFinite(sum(branchBuckets.queriesAvg), 0), 0) AS queries,
          ifNull(ifNotFinite(sum(branchBuckets.queryErrorsAvg), 0), 0) AS queryErrors,
          ifNull(ifNotFinite(sum(branchBuckets.rowsReadAvg), 0), 0) AS rowsRead,
          ifNull(ifNotFinite(sum(branchBuckets.rowsWrittenAvg), 0), 0) AS rowsWritten,
          sum(branchBuckets.queriesPts) AS queriesSamples,
          sum(branchBuckets.queryErrorsPts) AS queryErrorsSamples,
          sum(branchBuckets.rowsReadPts) AS rowsReadSamples,
          sum(branchBuckets.rowsWrittenPts) AS rowsWrittenSamples,
          sum(branchBuckets.latencyP50Pts) AS latencyP50Samples,
          sum(branchBuckets.latencyP95Pts) AS latencyP95Samples,
          sum(branchBuckets.latencyP99Pts) AS latencyP99Samples,
          ifNull(ifNotFinite(max(branchBuckets.latencyP50), 0), 0) AS latencyP50Ms,
          ifNull(ifNotFinite(max(branchBuckets.latencyP95), 0), 0) AS latencyP95Ms,
          ifNull(ifNotFinite(max(branchBuckets.latencyP99), 0), 0) AS latencyP99Ms,
          sum(branchBuckets.iopsPts) AS iopsSamples,
          sum(branchBuckets.rssPts) AS rssSamples,
          sum(branchBuckets.cachePts) AS cacheSamples,
          ifNull(ifNotFinite(sum(branchBuckets.iopsAvg), 0), 0) AS iops,
          ifNull(ifNotFinite(sum(branchBuckets.memRssAvg), 0), 0) AS memRssBytes,
          ifNull(ifNotFinite(sum(branchBuckets.memCacheAvg), 0), 0) AS memCacheBytes,
          sum(branchBuckets.clusterPts) AS clusterSamples,
          argMax(branchBuckets.clusterCpuPts, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterCpuSamples,
          argMax(branchBuckets.clusterRamPts, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterRamSamples,
          argMax(branchBuckets.clusterCpu, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterCpuCores,
          argMax(branchBuckets.clusterRam, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterRamBytes,
          argMax(branchBuckets.clusterSku, if(branchBuckets.clusterPts > 0, branchBuckets.clusterCpu * 1099511627776 + branchBuckets.clusterRam, -1)) AS clusterName
        FROM (SELECT
          points.branch AS branch,
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          ifNull(ifNotFinite(avgIf(points.totalConnections, points.connectionsN > 0), 0), 0) AS connectionsAvg,
          max(points.cpuMax) AS cpuMax,
          max(points.memMax) AS memMax,
          max(points.lagMax) AS lagMax,
          maxIf(100 - (points.availableBytes / points.capacityBytes * 100), (points.availableN > 0 AND points.capacityBytes > 0)) AS storageUsedPercent,
          countIf(points.availableN > 0) AS storagePts,
          ifNull(ifNotFinite(avgIf(points.capacityTotal, (points.availableN > 0 AND points.capacityTotal > 0)), 0), 0) AS capacityAvg,
          ifNull(ifNotFinite(avgIf(points.capacityTotal - points.availableTotal, (points.availableN > 0 AND points.capacityTotal > 0)), 0), 0) AS usedAvg,
          ifNull(ifNotFinite(avgIf(points.walAt, points.walN > 0), 0), 0) AS walAvg,
          countIf(points.walN > 0) AS walPts,
          ifNull(ifNotFinite(avgIf(points.queriesAt, points.queriesN > 0), 0), 0) AS queriesAvg,
          ifNull(ifNotFinite(avgIf(points.queryErrorsAt, points.queryErrorsN > 0), 0), 0) AS queryErrorsAvg,
          ifNull(ifNotFinite(avgIf(points.rowsReadAt, points.rowsReadN > 0), 0), 0) AS rowsReadAvg,
          ifNull(ifNotFinite(avgIf(points.rowsWrittenAt, points.rowsWrittenN > 0), 0), 0) AS rowsWrittenAvg,
          countIf(points.queriesN > 0) AS queriesPts,
          countIf(points.queryErrorsN > 0) AS queryErrorsPts,
          countIf(points.rowsReadN > 0) AS rowsReadPts,
          countIf(points.rowsWrittenN > 0) AS rowsWrittenPts,
          maxIf(points.latencyP50, points.latencyP50N > 0) AS latencyP50,
          maxIf(points.latencyP95, points.latencyP95N > 0) AS latencyP95,
          maxIf(points.latencyP99, points.latencyP99N > 0) AS latencyP99,
          countIf(points.latencyP50N > 0) AS latencyP50Pts,
          countIf(points.latencyP95N > 0) AS latencyP95Pts,
          countIf(points.latencyP99N > 0) AS latencyP99Pts,
          ifNull(ifNotFinite(avgIf(points.iopsAt, points.iopsN > 0), 0), 0) AS iopsAvg,
          countIf(points.iopsN > 0) AS iopsPts,
          ifNull(ifNotFinite(avgIf(points.memRss, points.rssN > 0), 0), 0) AS memRssAvg,
          ifNull(ifNotFinite(avgIf(points.memCache, points.cacheN > 0), 0), 0) AS memCacheAvg,
          countIf(points.rssN > 0) AS rssPts,
          countIf(points.cacheN > 0) AS cachePts,
          maxIf(points.clusterCpuAt, points.clusterCpuN > 0) AS clusterCpu,
          maxIf(points.clusterRamAt, points.clusterRamN > 0) AS clusterRam,
          anyIf(points.clusterSkuAt, (points.clusterCpuN > 0 OR points.clusterRamN > 0)) AS clusterSku,
          countIf((points.clusterCpuN > 0 OR points.clusterRamN > 0)) AS clusterPts,
          countIf(points.clusterCpuN > 0) AS clusterCpuPts,
          countIf(points.clusterRamN > 0) AS clusterRamPts
        FROM (SELECT
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) AS branch,
          metrics_gauge.TimeUnix AS t,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_edge_active_connections', 'planetscale_edge_postgres_active_connections', 'planetscale_api_connections')) AS totalConnections,
          countIf(metrics_gauge.MetricName IN ('planetscale_edge_active_connections', 'planetscale_edge_postgres_active_connections', 'planetscale_api_connections')) AS connectionsN,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_pods_cpu_util_percentages', 'planetscale_vtgate_cpu_util_percentages')) AS cpuMax,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_pods_mem_util_percentages', 'planetscale_vtgate_mem_util_percentages')) AS memMax,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_mysql_replica_lag_seconds', 'planetscale_vttablet_replication_lag', 'planetscale_postgres_replica_lag_seconds')) AS lagMax,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_capacity_bytes')) AS capacityBytes,
          minIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS availableBytes,
          countIf(metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS availableN,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_capacity_bytes')) AS capacityTotal,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS availableTotal,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_postgres_wal_size_bytes')) AS walAt,
          countIf(metrics_gauge.MetricName IN ('planetscale_postgres_wal_size_bytes')) AS walN,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_queries') AS queriesAt,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_query_errors') AS queryErrorsAt,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_rows_read') AS rowsReadAt,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_rows_written') AS rowsWrittenAt,
          countIf(metrics_gauge.MetricName = 'planetscale_api_queries') AS queriesN,
          countIf(metrics_gauge.MetricName = 'planetscale_api_query_errors') AS queryErrorsN,
          countIf(metrics_gauge.MetricName = 'planetscale_api_rows_read') AS rowsReadN,
          countIf(metrics_gauge.MetricName = 'planetscale_api_rows_written') AS rowsWrittenN,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_latency_p50_ms') AS latencyP50,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_latency_p95_ms') AS latencyP95,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_api_latency_p99_ms') AS latencyP99,
          countIf(metrics_gauge.MetricName = 'planetscale_api_latency_p50_ms') AS latencyP50N,
          countIf(metrics_gauge.MetricName = 'planetscale_api_latency_p95_ms') AS latencyP95N,
          countIf(metrics_gauge.MetricName = 'planetscale_api_latency_p99_ms') AS latencyP99N,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_pods_iops_total') AS iopsAt,
          countIf(metrics_gauge.MetricName = 'planetscale_pods_iops_total') AS iopsN,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_primary_memory_rss_bytes') AS memRss,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_primary_memory_active_cache_bytes') AS memCache,
          countIf(metrics_gauge.MetricName = 'planetscale_primary_memory_rss_bytes') AS rssN,
          countIf(metrics_gauge.MetricName = 'planetscale_primary_memory_active_cache_bytes') AS cacheN,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_cluster_cpu_cores') AS clusterCpuAt,
          countIf(metrics_gauge.MetricName = 'planetscale_cluster_cpu_cores') AS clusterCpuN,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'planetscale_cluster_ram_bytes') AS clusterRamAt,
          countIf(metrics_gauge.MetricName = 'planetscale_cluster_ram_bytes') AS clusterRamN,
          anyIf(metrics_gauge.Attributes['planetscale_cluster_name'], metrics_gauge.MetricName IN ('planetscale_cluster_cpu_cores', 'planetscale_cluster_ram_bytes')) AS clusterSkuAt
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('planetscale_edge_active_connections', 'planetscale_edge_postgres_active_connections', 'planetscale_api_connections', 'planetscale_pods_cpu_util_percentages', 'planetscale_vtgate_cpu_util_percentages', 'planetscale_pods_mem_util_percentages', 'planetscale_vtgate_mem_util_percentages', 'planetscale_mysql_replica_lag_seconds', 'planetscale_vttablet_replication_lag', 'planetscale_postgres_replica_lag_seconds', 'planetscale_volume_capacity_bytes', 'planetscale_volume_available_bytes', 'planetscale_postgres_wal_size_bytes', 'planetscale_api_queries', 'planetscale_api_query_errors', 'planetscale_api_rows_read', 'planetscale_api_rows_written', 'planetscale_api_latency_p50_ms', 'planetscale_api_latency_p95_ms', 'planetscale_api_latency_p99_ms', 'planetscale_pods_iops_total', 'planetscale_primary_memory_rss_bytes', 'planetscale_primary_memory_active_cache_bytes', 'planetscale_cluster_cpu_cores', 'planetscale_cluster_ram_bytes')
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'maple-prd'
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY t, branch) AS points
        GROUP BY branch, bucket) AS branchBuckets
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:planetscale-map:planetscaleBranchConnectionsSQL:default
SELECT
          conn.database AS database,
          conn.branch AS branch,
          ifNull(ifNotFinite(avg(conn.totalConnections), 0), 0) AS connectionsAvg,
          max(conn.totalConnections) AS connectionsMax
        FROM (SELECT
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) AS database,
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) AS branch,
          metrics_gauge.TimeUnix AS t,
          sum(metrics_gauge.Value) AS totalConnections
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('planetscale_edge_active_connections', 'planetscale_edge_postgres_active_connections', 'planetscale_api_connections')
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'maple-prd'
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY database, branch, t) AS conn
        GROUP BY database, branch
        LIMIT 500
        FORMAT JSON

-- builder:planetscale-map:planetscaleBranchGaugesSQL:default
SELECT
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) AS database,
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) AS branch,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_pods_cpu_util_percentages', 'planetscale_vtgate_cpu_util_percentages')) AS cpuMaxPercent,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_pods_mem_util_percentages', 'planetscale_vtgate_mem_util_percentages')) AS memMaxPercent,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_mysql_replica_lag_seconds', 'planetscale_vttablet_replication_lag', 'planetscale_postgres_replica_lag_seconds')) AS replicaLagMaxSeconds
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('planetscale_pods_cpu_util_percentages', 'planetscale_vtgate_cpu_util_percentages', 'planetscale_pods_mem_util_percentages', 'planetscale_vtgate_mem_util_percentages', 'planetscale_mysql_replica_lag_seconds', 'planetscale_vttablet_replication_lag', 'planetscale_postgres_replica_lag_seconds')
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'maple-prd'
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY database, branch
        LIMIT 500
        FORMAT JSON

-- builder:planetscale-map:planetscaleBranchStorageSQL:default
SELECT
          vol.database AS database,
          vol.branch AS branch,
          if((vol.capacityBytes > 0 AND vol.samples > 0), 100 - (vol.availableBytes / vol.capacityBytes * 100), 0) AS storageUsedPercent,
          vol.capacityBytes AS storageCapacityBytes,
          vol.availableBytes AS storageAvailableBytes,
          vol.samples AS storageSamples
        FROM (SELECT
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) AS database,
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) AS branch,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_capacity_bytes')) AS capacityBytes,
          minIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS availableBytes,
          countIf(metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS samples
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('planetscale_volume_capacity_bytes', 'planetscale_volume_available_bytes')
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) = 'maple-prd'
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY database, branch) AS vol
        LIMIT 500
        FORMAT JSON

-- builder:planetscale-map:planetscaleConnectionsSQL:default
SELECT
          conn.database AS database,
          ifNull(ifNotFinite(avg(conn.totalConnections), 0), 0) AS connectionsAvg,
          max(conn.totalConnections) AS connectionsMax
        FROM (SELECT
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) AS database,
          metrics_gauge.TimeUnix AS t,
          sum(metrics_gauge.Value) AS totalConnections
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('planetscale_edge_active_connections', 'planetscale_edge_postgres_active_connections', 'planetscale_api_connections')
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) != ''
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY database, t) AS conn
        GROUP BY database
        LIMIT 500
        FORMAT JSON

-- builder:planetscale-map:planetscaleGaugesSQL:default
SELECT
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) AS database,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_pods_cpu_util_percentages', 'planetscale_vtgate_cpu_util_percentages')) AS cpuMaxPercent,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_pods_mem_util_percentages', 'planetscale_vtgate_mem_util_percentages')) AS memMaxPercent,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_mysql_replica_lag_seconds', 'planetscale_vttablet_replication_lag', 'planetscale_postgres_replica_lag_seconds')) AS replicaLagMaxSeconds
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('planetscale_pods_cpu_util_percentages', 'planetscale_vtgate_cpu_util_percentages', 'planetscale_pods_mem_util_percentages', 'planetscale_vtgate_mem_util_percentages', 'planetscale_mysql_replica_lag_seconds', 'planetscale_vttablet_replication_lag', 'planetscale_postgres_replica_lag_seconds')
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) != ''
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY database
        LIMIT 500
        FORMAT JSON

-- builder:planetscale-map:planetscaleStorageSQL:default
SELECT
          vol.database AS database,
          max(if((vol.capacityBytes > 0 AND vol.samples > 0), 100 - (vol.availableBytes / vol.capacityBytes * 100), 0)) AS storageUsedPercent,
          sum(vol.samples) AS storageSamples
        FROM (SELECT
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) AS database,
          coalesce(nullIf(metrics_gauge.Attributes['planetscale_branch_name'], ''), metrics_gauge.Attributes['planetscale_branch']) AS branch,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_capacity_bytes')) AS capacityBytes,
          minIf(metrics_gauge.Value, metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS availableBytes,
          countIf(metrics_gauge.MetricName IN ('planetscale_volume_available_bytes')) AS samples
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('planetscale_volume_capacity_bytes', 'planetscale_volume_available_bytes')
          AND coalesce(nullIf(metrics_gauge.Attributes['planetscale_database_name'], ''), metrics_gauge.Attributes['planetscale_database']) != ''
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY database, branch) AS vol
        GROUP BY database
        LIMIT 500
        FORMAT JSON

-- builder:railway-infra:railwayServicesSQL:default
SELECT
          points.environmentId AS environmentId,
          points.serviceId AS serviceId,
          any(points.serviceName) AS serviceName,
          any(points.projectName) AS projectName,
          any(points.environmentName) AS environmentName,
          ifNull(ifNotFinite(avg(points.cpu), 0), 0) AS cpuAvg,
          max(points.cpu) AS cpuMax,
          max(points.cpuLimit) AS cpuLimit,
          ifNull(ifNotFinite(avg(points.memory), 0), 0) AS memoryAvg,
          max(points.memory) AS memoryMax,
          max(points.memoryLimit) AS memoryLimit,
          max(points.replicas) AS replicas,
          max(points.t) AS lastSeen
        FROM (SELECT
          metrics_gauge.ResourceAttributes['railway.environment.id'] AS environmentId,
          metrics_gauge.ResourceAttributes['railway.service.id'] AS serviceId,
          metrics_gauge.TimeUnix AS t,
          any(metrics_gauge.ServiceName) AS serviceName,
          any(metrics_gauge.ResourceAttributes['railway.project.name']) AS projectName,
          any(metrics_gauge.ResourceAttributes['railway.environment.name']) AS environmentName,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'railway.cpu.usage') AS cpu,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'railway.cpu.limit') AS cpuLimit,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'railway.memory.usage') AS memory,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'railway.memory.limit') AS memoryLimit,
          uniqIf(metrics_gauge.ResourceAttributes['railway.replica.id'], metrics_gauge.MetricName = 'railway.cpu.usage') AS replicas
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('railway.cpu.usage', 'railway.cpu.limit', 'railway.memory.usage', 'railway.memory.limit', 'railway.network.io', 'railway.disk.usage')
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY environmentId, serviceId, t) AS points
        GROUP BY environmentId, serviceId
        ORDER BY projectName ASC, environmentName ASC, serviceName ASC
        LIMIT 1000
        FORMAT JSON

-- builder:railway-infra:railwayServiceTimeseriesSQL:default
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          ifNull(ifNotFinite(avg(points.cpu), 0), 0) AS cpuAvg,
          max(points.cpu) AS cpuMax,
          max(points.cpuLimit) AS cpuLimit,
          ifNull(ifNotFinite(avg(points.memory), 0), 0) AS memoryAvg,
          max(points.memory) AS memoryMax,
          max(points.memoryLimit) AS memoryLimit,
          ifNull(ifNotFinite(avg(points.networkRx), 0), 0) AS networkRx,
          ifNull(ifNotFinite(avg(points.networkTx), 0), 0) AS networkTx,
          max(points.diskVolume) AS diskVolume,
          max(points.diskEphemeral) AS diskEphemeral,
          max(points.replicas) AS replicas
        FROM (SELECT
          metrics_gauge.TimeUnix AS t,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'railway.cpu.usage') AS cpu,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'railway.cpu.limit') AS cpuLimit,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'railway.memory.usage') AS memory,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'railway.memory.limit') AS memoryLimit,
          sumIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'railway.network.io' AND metrics_gauge.Attributes['network.io.direction'] = 'receive')) AS networkRx,
          sumIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'railway.network.io' AND metrics_gauge.Attributes['network.io.direction'] = 'transmit')) AS networkTx,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'railway.disk.usage' AND metrics_gauge.Attributes['railway.disk.kind'] = 'volume')) AS diskVolume,
          sumIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'railway.disk.usage' AND metrics_gauge.Attributes['railway.disk.kind'] = 'ephemeral')) AS diskEphemeral,
          uniqIf(metrics_gauge.ResourceAttributes['railway.replica.id'], metrics_gauge.MetricName = 'railway.cpu.usage') AS replicas
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('railway.cpu.usage', 'railway.cpu.limit', 'railway.memory.usage', 'railway.memory.limit', 'railway.network.io', 'railway.disk.usage')
          AND metrics_gauge.ResourceAttributes['railway.environment.id'] = 'env_1'
          AND metrics_gauge.ResourceAttributes['railway.service.id'] = 'svc_1'
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY t) AS points
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:setup-audit:auditAttributeKeyInventoryQuery:default
SELECT
          attribute_keys_hourly.AttributeScope AS scope,
          attribute_keys_hourly.AttributeKey AS attributeKey,
          sum(attribute_keys_hourly.UsageCount) AS usageCount
        FROM attribute_keys_hourly
        WHERE attribute_keys_hourly.OrgId = 'org_sql_catalog'
          AND attribute_keys_hourly.AttributeScope IN ('span', 'resource', 'log', 'metric')
          AND attribute_keys_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND attribute_keys_hourly.Hour <= '2026-01-03 14:15:00'
        GROUP BY scope, attributeKey
        ORDER BY usageCount DESC
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditDbEdgeIdentityQuery:default
SELECT
          service_map_db_edges_hourly.ServiceName AS serviceName,
          service_map_db_edges_hourly.DbSystem AS dbSystem,
          service_map_db_edges_hourly.DbNamespace AS dbNamespace,
          sum(service_map_db_edges_hourly.CallCount) AS callCount
        FROM service_map_db_edges_hourly
        WHERE service_map_db_edges_hourly.OrgId = 'org_sql_catalog'
          AND service_map_db_edges_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND service_map_db_edges_hourly.Hour <= toStartOfHour(toDateTime('2026-01-03 14:15:00'))
          AND service_map_db_edges_hourly.DbSystem != ''
        GROUP BY serviceName, dbSystem, dbNamespace
        ORDER BY callCount DESC
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditInboundRoutesQuery:default
SELECT
          f.serviceName AS serviceName,
          f.route AS route,
          count() AS traceCount
        FROM (SELECT
          traces.TraceId AS TraceId,
          argMin(traces.ServiceName, traces.Timestamp) AS serviceName,
          argMin(if(SpanAttributes['http.route'] != '', SpanAttributes['http.route'], replaceRegexpAll(arrayStringConcat(arrayMap(tok -> multiIf(match(tok, '^[A-Za-z]+_[A-Za-z0-9]{12,}$') AND match(tok, '[0-9]'), '{id}', match(tok, '^[0-9a-fA-F]{8,}$') AND match(tok, '[0-9]'), '{hex}', tok), extractAll(replaceRegexpAll(replaceRegexpOne(if(SpanAttributes['url.path'] != '', SpanAttributes['url.path'], SpanAttributes['http.target']), '[?#].*$', ''), '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', '{uuid}'), '[A-Za-z0-9_]+|[^A-Za-z0-9_]+'))), '[0-9]+', '{n}')), traces.Timestamp) AS route
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.ServiceName IN ('maple-api')
          AND traces.Timestamp >= '2026-01-01 08:30:00'
          AND traces.Timestamp < '2026-01-03 14:15:00'
          AND traces.SpanKind IN ('Server', 'Consumer')
          AND traces.ParentSpanId != ''
          AND traces.TraceId IN ('0af7651916cd43dd8448eb211c80319c')
        GROUP BY TraceId) AS f
        GROUP BY serviceName, route
        ORDER BY traceCount DESC
        LIMIT 50
        FORMAT JSON

-- builder:setup-audit:auditLogCorrelationQuery:default
SELECT
          logs.ServiceName AS serviceName,
          count() AS logCount,
          countIf(logs.TraceId = '') AS uncorrelatedCount,
          countIf(upper(SeverityText) IN ('ERROR', 'FATAL')) AS errorLogCount,
          countIf((logs.TraceId = '' AND upper(SeverityText) IN ('ERROR', 'FATAL'))) AS uncorrelatedErrorCount,
          groupUniqArrayIf(10)(SeverityText, SeverityText != '' AND replaceRegexpOne(upper(trim(SeverityText)), '[0-9]+$', '') NOT IN ('TRACE', 'DEBUG', 'INFO', 'WARN', 'WARNING', 'ERROR', 'FATAL') AND SeverityNumber BETWEEN 1 AND 24) AS numberedOddSeverities,
          groupUniqArrayIf(10)(SeverityText, SeverityText != '' AND replaceRegexpOne(upper(trim(SeverityText)), '[0-9]+$', '') NOT IN ('TRACE', 'DEBUG', 'INFO', 'WARN', 'WARNING', 'ERROR', 'FATAL') AND NOT (SeverityNumber BETWEEN 1 AND 24)) AS unnumberedOddSeverities
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ServiceName NOT IN ('maple-uptime', 'github-actions')
        GROUP BY serviceName
        ORDER BY logCount DESC
        LIMIT 500
        FORMAT JSON

-- builder:setup-audit:auditLogSeverityByServiceQuery:default
SELECT
          logs_aggregates_hourly.ServiceName AS serviceName,
          logs_aggregates_hourly.SeverityText AS severityText,
          sum(logs_aggregates_hourly.Count) AS logCount
        FROM logs_aggregates_hourly
        WHERE logs_aggregates_hourly.OrgId = 'org_sql_catalog'
          AND logs_aggregates_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND logs_aggregates_hourly.Hour <= toStartOfHour(toDateTime('2026-01-03 14:15:00'))
        GROUP BY serviceName, severityText
        ORDER BY logCount DESC
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditMetricLabelByMetricQuery:default
SELECT
          multiIf(metrics_sum.ServiceName LIKE 'cloudflare/%', 'cloudflare/', metrics_sum.ServiceName) AS serviceName,
          metrics_sum.MetricName AS metricName,
          [uniqIf(metrics_sum.Attributes['url.path'], mapContains(metrics_sum.Attributes, 'url.path'))] AS valueCardinalities
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00'
          AND mapContains(metrics_sum.Attributes, 'url.path')
        GROUP BY serviceName, metricName
        ORDER BY arrayMax(valueCardinalities) DESC
        LIMIT 200
        FORMAT JSON

-- builder:setup-audit:auditMetricLabelCardinalityQuery:default
SELECT
          attribute_values_hourly.AttributeKey AS attributeKey,
          uniq(attribute_values_hourly.AttributeValue) AS valueCardinality,
          sum(attribute_values_hourly.UsageCount) AS usageCount
        FROM attribute_values_hourly
        WHERE attribute_values_hourly.OrgId = 'org_sql_catalog'
          AND attribute_values_hourly.AttributeScope = 'metric'
          AND attribute_values_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND attribute_values_hourly.Hour <= '2026-01-03 14:15:00'
        GROUP BY attributeKey
        ORDER BY valueCardinality DESC
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditOrphanSpansSQL:default
SELECT
          c.ServiceName AS serviceName,
          count() AS childCount,
          countIf(p.SpanId = '') AS orphanCount,
          countIf((p.SpanId = '' AND match(c.TraceState, 'th:[0-9a-f]+'))) AS sampledOrphanCount,
          countIf(((p.SpanId = '' AND NOT (match(c.TraceState, 'th:[0-9a-f]+'))) AND r.TraceId = '')) AS externalParentCount,
          groupUniqArrayIf(3)(c.TraceId, (p.SpanId = '' AND r.TraceId != '')) AS sampleTraceIds
        FROM (SELECT
          service_map_children.TraceId AS TraceId,
          service_map_children.ParentSpanId AS ParentSpanId,
          service_map_children.ServiceName AS ServiceName,
          service_map_children.TraceState AS TraceState
        FROM service_map_children
        WHERE service_map_children.OrgId = 'org_sql_catalog'
          AND service_map_children.Timestamp >= '2026-01-01 10:30:00'
          AND service_map_children.Timestamp < '2026-01-03 14:15:00'
          AND service_map_children.ParentSpanId != '') AS c
        LEFT JOIN (SELECT
          service_map_spans.TraceId AS TraceId,
          service_map_spans.SpanId AS SpanId
        FROM service_map_spans
        WHERE service_map_spans.OrgId = 'org_sql_catalog'
          AND service_map_spans.Timestamp >= '2026-01-01 08:30:00'
          AND service_map_spans.Timestamp < '2026-01-03 14:15:00') AS p ON (c.TraceId = p.TraceId AND c.ParentSpanId = p.SpanId)
        LEFT JOIN (SELECT
          trace_list_mv.TraceId AS TraceId
        FROM trace_list_mv
        WHERE trace_list_mv.OrgId = 'org_sql_catalog'
          AND trace_list_mv.Timestamp >= '2026-01-01 08:30:00'
          AND trace_list_mv.Timestamp < '2026-01-03 14:15:00'
        GROUP BY TraceId) AS r ON c.TraceId = r.TraceId
        GROUP BY serviceName
        ORDER BY orphanCount DESC
        LIMIT 200
        FORMAT JSON

-- builder:setup-audit:auditPeerValueInventoryQuery:default
SELECT
          attribute_values_hourly.AttributeKey AS attributeKey,
          attribute_values_hourly.AttributeValue AS attributeValue,
          sum(attribute_values_hourly.UsageCount) AS usageCount
        FROM attribute_values_hourly
        WHERE attribute_values_hourly.OrgId = 'org_sql_catalog'
          AND attribute_values_hourly.AttributeScope = 'span'
          AND attribute_values_hourly.AttributeKey IN ('service.peer.name', 'peer.service', 'db.system', 'db.system.name', 'messaging.system', 'rpc.system.name', 'rpc.system')
          AND attribute_values_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND attribute_values_hourly.Hour <= '2026-01-03 14:15:00'
          AND attribute_values_hourly.AttributeValue != ''
        GROUP BY attributeKey, attributeValue
        ORDER BY usageCount DESC
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditResourceKeyServicesQuery:default
SELECT
          traces.ServiceName AS serviceName,
          [countIf(mapContains(traces.ResourceAttributes, 'deployment.commit_sha')), countIf(mapContains(traces.ResourceAttributes, 'env'))] AS keyCounts,
          [countIf((((traces.ResourceAttributes['deployment.commit_sha'] != '' AND traces.ResourceAttributes['service.version'] != '') AND (traces.ResourceAttributes['deployment.commit_sha'] = traces.ResourceAttributes['service.version'] OR ((traces.ResourceAttributes['service.version'] LIKE (replace(replace(replace(traces.ResourceAttributes['deployment.commit_sha'], '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%') AND match(traces.ResourceAttributes['deployment.commit_sha'], '^.{7,}')) OR (traces.ResourceAttributes['deployment.commit_sha'] LIKE (replace(replace(replace(traces.ResourceAttributes['service.version'], '\\', '\\\\'), '%', '\\%'), '_', '\\_') || '%') AND match(traces.ResourceAttributes['service.version'], '^.{7,}'))))) AND NOT (match(traces.ResourceAttributes['deployment.commit_sha'], '^[0-9a-fA-F]{7,40}$'))))] AS duplicateCounts
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.ResourceAttributes, 'deployment.commit_sha') OR mapContains(traces.ResourceAttributes, 'env'))
        GROUP BY serviceName
        ORDER BY arraySum(keyCounts) DESC, serviceName ASC
        LIMIT 20
        FORMAT JSON

-- builder:setup-audit:auditResourceValueSamplesQuery:default
SELECT
          attribute_values_hourly.AttributeKey AS attributeKey,
          attribute_values_hourly.AttributeValue AS attributeValue,
          sum(attribute_values_hourly.UsageCount) AS usageCount
        FROM attribute_values_hourly
        WHERE attribute_values_hourly.OrgId = 'org_sql_catalog'
          AND attribute_values_hourly.AttributeScope = 'resource'
          AND attribute_values_hourly.AttributeKey IN ('deployment.commit_sha', 'env')
          AND attribute_values_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND attribute_values_hourly.Hour <= '2026-01-03 14:15:00'
        GROUP BY attributeKey, attributeValue
        ORDER BY usageCount DESC
        LIMIT 50
        FORMAT JSON

-- builder:setup-audit:auditRootlessTracesSQL:default
SELECT
          t.entryService AS entryService,
          count() AS traceCount,
          countIf(r.TraceId = '') AS rootlessCount,
          countIf((r.TraceId = '' AND (t.thresholdSampled = 1 OR t.unkeptSpans = 0))) AS sampledRootlessCount,
          countIf(((r.TraceId = '' AND NOT ((t.thresholdSampled = 1 OR t.unkeptSpans = 0))) AND t.externalParent = 1)) AS externalParentCount,
          groupUniqArrayIf(10)(t.TraceId, ((r.TraceId = '' AND NOT ((t.thresholdSampled = 1 OR t.unkeptSpans = 0))) AND t.externalParent = 1)) AS externalTraceIds,
          sum(count()) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS orgTraceCount,
          sum(countIf(r.TraceId = '')) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS orgRootlessCount,
          sum(countIf((r.TraceId = '' AND (t.thresholdSampled = 1 OR t.unkeptSpans = 0)))) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS orgSampledRootlessCount,
          sum(countIf(((r.TraceId = '' AND NOT ((t.thresholdSampled = 1 OR t.unkeptSpans = 0))) AND t.externalParent = 1))) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS orgExternalParentCount
        FROM (SELECT
          traces.TraceId AS TraceId,
          argMin(traces.ServiceName, traces.Timestamp) AS entryService,
          max(match(traces.TraceState, 'th:[0-9a-f]+')) AS thresholdSampled,
          countIf(NOT ((traces.StatusCode = 'Error' OR traces.Duration >= 2000000000))) AS unkeptSpans,
          argMin(toUInt8(SpanKind IN ('Server', 'Consumer') AND ParentSpanId != ''), (Timestamp, SpanKind NOT IN ('Server', 'Consumer'))) AS externalParent
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 08:30:00'
          AND traces.Timestamp < '2026-01-03 14:15:00'
        GROUP BY TraceId
        HAVING min(traces.Timestamp) >= '2026-01-01 10:30:00') AS t
        LEFT JOIN (SELECT
          trace_list_mv.TraceId AS TraceId
        FROM trace_list_mv
        WHERE trace_list_mv.OrgId = 'org_sql_catalog'
          AND trace_list_mv.Timestamp >= '2026-01-01 08:30:00'
          AND trace_list_mv.Timestamp < '2026-01-03 14:15:00'
        GROUP BY TraceId) AS r ON t.TraceId = r.TraceId
        GROUP BY entryService
        ORDER BY traceCount DESC
        LIMIT 1000
        FORMAT JSON

-- builder:setup-audit:auditSamplingByServiceQuery:default
SELECT
          service_overview_hourly.ServiceName AS serviceName,
          sum(service_overview_hourly.SpanCount) AS spanCount,
          sum(service_overview_hourly.EstimatedSpanCount) AS estimatedSpanCount,
          sumIf(service_overview_hourly.SpanCount, service_overview_hourly.CommitSha != '') AS commitTaggedSpanCount
        FROM service_overview_hourly
        WHERE service_overview_hourly.OrgId = 'org_sql_catalog'
          AND service_overview_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND service_overview_hourly.Hour <= toStartOfHour(toDateTime('2026-01-03 14:15:00'))
        GROUP BY serviceName
        ORDER BY spanCount DESC
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditSensitiveKeyEmittersQuery:default
SELECT
          traces.ServiceName AS serviceName,
          traces.SpanName AS spanName,
          [countIf(mapContains(traces.SpanAttributes, 'http.request.header.authorization'))] AS keyCounts
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND mapContains(traces.SpanAttributes, 'http.request.header.authorization')
        GROUP BY serviceName, spanName
        ORDER BY arraySum(keyCounts) DESC, serviceName ASC, spanName ASC
        LIMIT 20
        FORMAT JSON

-- builder:setup-audit:auditServiceIdentityQuery:default
SELECT
          service_overview_hourly.ServiceName AS serviceName,
          groupUniqArrayIf(5)(service_overview_hourly.ServiceNamespace, service_overview_hourly.ServiceNamespace != '') AS namespaces,
          groupUniqArrayIf(10)(service_overview_hourly.DeploymentEnv, service_overview_hourly.DeploymentEnv != '') AS environments
        FROM service_overview_hourly
        WHERE service_overview_hourly.OrgId = 'org_sql_catalog'
          AND service_overview_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND service_overview_hourly.Hour <= toStartOfHour(toDateTime('2026-01-03 14:15:00'))
        GROUP BY serviceName
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditServiceResourceKeysQuery:default
SELECT
          traces.ServiceName AS serviceName,
          count() AS spanCount,
          [countIf(mapContains(traces.ResourceAttributes, 'service.version')), countIf(mapContains(traces.ResourceAttributes, 'vcs.repository.url.full'))] AS keyCounts
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.IsEntryPoint = 1
        GROUP BY serviceName
        ORDER BY spanCount DESC
        LIMIT 500
        FORMAT JSON

-- builder:setup-audit:auditServiceSdkQuery:default
SELECT
          service_runtimes_hourly.ServiceName AS serviceName,
          groupUniqArrayIf(5)(service_runtimes_hourly.SdkLanguage, service_runtimes_hourly.SdkLanguage != '') AS sdkLanguages
        FROM service_runtimes_hourly
        WHERE service_runtimes_hourly.OrgId = 'org_sql_catalog'
          AND service_runtimes_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND service_runtimes_hourly.Hour <= toStartOfHour(toDateTime('2026-01-03 14:15:00'))
        GROUP BY serviceName
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditSpanNameTemplatesQuery:default
SELECT
          t.serviceName AS serviceName,
          sum(t.names) AS rawNameCount,
          count() AS templateCount,
          max(t.names) AS topTemplateNameCount,
          argMax(t.examples, t.names) AS exampleNames
        FROM (SELECT
          n.serviceName AS serviceName,
          replaceRegexpAll(arrayStringConcat(arrayMap(tok -> multiIf(match(tok, '^[A-Za-z]+_[A-Za-z0-9]{12,}$') AND match(tok, '[0-9]'), '{id}', match(tok, '^[0-9a-fA-F]{8,}$') AND match(tok, '[0-9]'), '{hex}', tok), extractAll(replaceRegexpAll(spanName, '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}', '{uuid}'), '[A-Za-z0-9_]+|[^A-Za-z0-9_]+'))), '[0-9]+', '{n}') AS template,
          count() AS names,
          groupArray(3)(spanName) AS examples
        FROM (SELECT
          traces_aggregates_hourly.ServiceName AS serviceName,
          traces_aggregates_hourly.SpanName AS spanName
        FROM traces_aggregates_hourly
        WHERE traces_aggregates_hourly.OrgId = 'org_sql_catalog'
          AND traces_aggregates_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND traces_aggregates_hourly.Hour <= toStartOfHour(toDateTime('2026-01-03 14:15:00'))
        GROUP BY serviceName, spanName) AS n
        GROUP BY serviceName, template) AS t
        GROUP BY serviceName
        HAVING sum(t.names) > 100
        ORDER BY rawNameCount DESC
        LIMIT 200
        FORMAT JSON

-- builder:setup-audit:auditSpanProfileByServiceQuery:default
SELECT
          traces_aggregates_hourly.ServiceName AS serviceName,
          sum(traces_aggregates_hourly.WeightedCount) AS weightedSpanCount,
          sum(traces_aggregates_hourly.WeightedErrorCount) AS weightedErrorCount,
          sumIf(traces_aggregates_hourly.WeightedCount, traces_aggregates_hourly.SpanKind = 'Server') AS serverCount,
          sumIf(traces_aggregates_hourly.WeightedCount, traces_aggregates_hourly.SpanKind = 'Consumer') AS consumerCount,
          sumIf(traces_aggregates_hourly.WeightedCount, traces_aggregates_hourly.SpanKind = 'Client') AS clientCount,
          sumIf(traces_aggregates_hourly.WeightedCount, traces_aggregates_hourly.SpanKind = 'Producer') AS producerCount,
          sumIf(traces_aggregates_hourly.WeightedCount, traces_aggregates_hourly.DeploymentEnv = '') AS noEnvCount,
          uniq(traces_aggregates_hourly.SpanName) AS spanNameCount,
          groupUniqArrayIf(5)(StatusCode, StatusCode NOT IN ('Ok', 'Error', 'Unset', '')) AS badStatusCodes,
          groupUniqArrayIf(5)(SpanKind, SpanKind NOT IN ('Server', 'Client', 'Producer', 'Consumer', 'Internal', '')) AS badSpanKinds,
          arrayMap(p -> p.1, topKWeightedIf(1)((SpanName, SpanKind), toUInt64(WeightedCount), IsEntryPoint = 1 AND SpanKind NOT IN ('Server', 'Consumer'))) AS rootSpanNames,
          arrayMap(p -> p.2, topKWeightedIf(1)((SpanName, SpanKind), toUInt64(WeightedCount), IsEntryPoint = 1 AND SpanKind NOT IN ('Server', 'Consumer'))) AS rootSpanKinds
        FROM traces_aggregates_hourly
        WHERE traces_aggregates_hourly.OrgId = 'org_sql_catalog'
          AND traces_aggregates_hourly.Hour >= toStartOfHour(toDateTime('2026-01-01 10:30:00'))
          AND traces_aggregates_hourly.Hour <= toStartOfHour(toDateTime('2026-01-03 14:15:00'))
        GROUP BY serviceName
        ORDER BY weightedSpanCount DESC
        LIMIT 25
        FORMAT JSON

-- builder:setup-audit:auditUncorrelatedLogMessagesQuery:default
SELECT
          logs.ServiceName AS serviceName,
          topK(1)(leftUTF8(Body, 120)) AS topMessages
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName IN ('maple-api')
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.TraceId = ''
        GROUP BY serviceName
        LIMIT 50
        FORMAT JSON

-- builder:supabase-infra:supabaseProjectCpuSQL:default
SELECT
          buckets.projectRef AS projectRef,
          ifNull(ifNotFinite(greatest(1 - (sum(buckets.idle) / sum(buckets.total)), 0), 0), 0) AS cpuAvg,
          ifNull(ifNotFinite(maxIf(1 - (buckets.idle / buckets.total), buckets.total > 0), 0), 0) AS cpuMax
        FROM (SELECT
          deltas.projectRef AS projectRef,
          toStartOfInterval(deltas.t, INTERVAL 300 SECOND) AS bucket,
          sumIf(deltas.delta, deltas.mode = 'idle') AS idle,
          sum(deltas.delta) AS total
        FROM (SELECT
          metrics_sum.Attributes['supabase_project_ref'] AS projectRef,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metricName,
          metrics_sum.Attributes['mode'] AS mode,
          metrics_sum.Attributes['device'] AS device,
          multiIf(lagInFrame(metrics_sum.TimeUnix, 1, metrics_sum.TimeUnix) OVER (PARTITION BY metrics_sum.MetricName, cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) ORDER BY metrics_sum.TimeUnix ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) = metrics_sum.TimeUnix, 1, 0) AS isFirst,
          multiIf(AggregationTemporality = 1, metrics_sum.Value, metrics_sum.Value < lagInFrame(metrics_sum.Value, 1, metrics_sum.Value) OVER (PARTITION BY metrics_sum.MetricName, cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) ORDER BY metrics_sum.TimeUnix ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW), metrics_sum.Value, (metrics_sum.StartTimeUnix > lagInFrame(metrics_sum.TimeUnix, 1, metrics_sum.TimeUnix) OVER (PARTITION BY metrics_sum.MetricName, cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) ORDER BY metrics_sum.TimeUnix ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AND metrics_sum.StartTimeUnix < metrics_sum.TimeUnix), metrics_sum.Value, metrics_sum.Value - lagInFrame(metrics_sum.Value, 1, metrics_sum.Value) OVER (PARTITION BY metrics_sum.MetricName, cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) ORDER BY metrics_sum.TimeUnix ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)) AS delta
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName = 'node_cpu_seconds_total'
          AND metrics_sum.Attributes['supabase_project_ref'] != ''
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00' - INTERVAL 120 SECOND
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00') AS deltas
        WHERE deltas.t >= '2026-01-01 10:30:00'
        GROUP BY projectRef, bucket) AS buckets
        GROUP BY projectRef
        ORDER BY projectRef ASC
        LIMIT 1000
        FORMAT JSON

-- builder:supabase-infra:supabaseProjectGaugeSeriesSQL:default
SELECT
          toStartOfInterval(points.t, INTERVAL 300 SECOND) AS bucket,
          ifNull(ifNotFinite(avgIf(1 - (points.memAvailable / points.memTotal), (points.memTotal > 0 AND points.memAvailableSamples > 0)), 0), 0) AS memoryAvg,
          ifNull(ifNotFinite(maxIf(1 - (points.memAvailable / points.memTotal), (points.memTotal > 0 AND points.memAvailableSamples > 0)), 0), 0) AS memoryMax,
          max(points.memTotal) AS memoryTotal,
          ifNull(ifNotFinite(maxIf(1 - (points.diskAvailable / points.diskSize), (points.diskSize > 0 AND points.diskAvailableSamples > 0)), 0), 0) AS diskUsed,
          max(points.diskSize) AS diskSize,
          maxIf(points.dbSize, points.dbSizeSamples > 0) AS dbSize,
          ifNull(ifNotFinite(avgIf(points.backends, points.backendSamples > 0), 0), 0) AS connectionsAvg,
          maxIf(points.backends, points.backendSamples > 0) AS connectionsMax,
          maxIf(points.maxConnections, points.maxConnectionsSamples > 0) AS maxConnections,
          ifNull(ifNotFinite(avgIf(points.poolerClients, points.poolerSamples > 0), 0), 0) AS poolerClients,
          max(points.authUsers) AS authUsers,
          sum(points.authSamples) AS authSamples,
          maxIf(points.postgrestPoolMax, points.postgrestPoolMaxSamples > 0) AS postgrestPoolMax,
          ifNull(ifNotFinite(avgIf(greatest(points.postgrestPoolMax - points.postgrestPoolAvailable, 0), (points.postgrestPoolMaxSamples > 0 AND points.postgrestPoolAvailableSamples > 0)), 0), 0) AS postgrestPoolInUse,
          maxIf(points.postgrestPoolWaiting, points.postgrestPoolWaitingSamples > 0) AS postgrestPoolWaiting
        FROM (SELECT
          metrics_gauge.Attributes['supabase_project_ref'] AS projectRef,
          metrics_gauge.TimeUnix AS t,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'node_memory_MemTotal_bytes') AS memTotal,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'node_memory_MemAvailable_bytes') AS memAvailable,
          countIf(metrics_gauge.MetricName = 'node_memory_MemAvailable_bytes') AS memAvailableSamples,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'node_filesystem_size_bytes' AND metrics_gauge.Attributes['mountpoint'] = '/data')) AS diskSize,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'node_filesystem_avail_bytes' AND metrics_gauge.Attributes['mountpoint'] = '/data')) AS diskAvailable,
          countIf((metrics_gauge.MetricName = 'node_filesystem_avail_bytes' AND metrics_gauge.Attributes['mountpoint'] = '/data')) AS diskAvailableSamples,
          sumIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'pg_database_size_bytes' AND metrics_gauge.Attributes['datname'] NOT IN ('template0', 'template1'))) AS dbSize,
          countIf((metrics_gauge.MetricName = 'pg_database_size_bytes' AND metrics_gauge.Attributes['datname'] NOT IN ('template0', 'template1'))) AS dbSizeSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pg_stat_database_num_backends') AS backends,
          countIf(metrics_gauge.MetricName = 'pg_stat_database_num_backends') AS backendSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pgbouncer_used_clients') AS poolerClients,
          countIf(metrics_gauge.MetricName = 'pgbouncer_used_clients') AS poolerSamples,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'max_connections_connection_count' AND metrics_gauge.Attributes['service_type'] = 'postgresql')) AS maxConnections,
          countIf((metrics_gauge.MetricName = 'max_connections_connection_count' AND metrics_gauge.Attributes['service_type'] = 'postgresql')) AS maxConnectionsSamples,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'auth_users_user_count' AND metrics_gauge.Value >= 0)) AS authUsers,
          countIf((metrics_gauge.MetricName = 'auth_users_user_count' AND metrics_gauge.Value >= 0)) AS authSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pgrst_db_pool_max') AS postgrestPoolMax,
          countIf(metrics_gauge.MetricName = 'pgrst_db_pool_max') AS postgrestPoolMaxSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pgrst_db_pool_available') AS postgrestPoolAvailable,
          countIf(metrics_gauge.MetricName = 'pgrst_db_pool_available') AS postgrestPoolAvailableSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pgrst_db_pool_waiting') AS postgrestPoolWaiting,
          countIf(metrics_gauge.MetricName = 'pgrst_db_pool_waiting') AS postgrestPoolWaitingSamples
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('node_memory_MemTotal_bytes', 'node_memory_MemAvailable_bytes', 'node_filesystem_size_bytes', 'node_filesystem_avail_bytes', 'pg_database_size_bytes', 'pg_stat_database_num_backends', 'pgbouncer_used_clients', 'max_connections_connection_count', 'auth_users_user_count', 'pgrst_db_pool_max', 'pgrst_db_pool_available', 'pgrst_db_pool_waiting')
          AND metrics_gauge.Attributes['supabase_project_ref'] = 'abcdefghijklmnopqrst'
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY projectRef, t) AS points
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:supabase-infra:supabaseProjectGaugesSQL:default
SELECT
          points.projectRef AS projectRef,
          ifNull(ifNotFinite(avgIf(1 - (points.memAvailable / points.memTotal), (points.memTotal > 0 AND points.memAvailableSamples > 0)), 0), 0) AS memoryAvg,
          ifNull(ifNotFinite(maxIf(1 - (points.memAvailable / points.memTotal), (points.memTotal > 0 AND points.memAvailableSamples > 0)), 0), 0) AS memoryMax,
          max(points.memTotal) AS memoryTotal,
          ifNull(ifNotFinite(maxIf(1 - (points.diskAvailable / points.diskSize), (points.diskSize > 0 AND points.diskAvailableSamples > 0)), 0), 0) AS diskUsedMax,
          max(points.diskSize) AS diskSize,
          maxIf(points.dbSize, points.dbSizeSamples > 0) AS dbSize,
          ifNull(ifNotFinite(avgIf(points.backends, points.backendSamples > 0), 0), 0) AS connectionsAvg,
          maxIf(points.backends, points.backendSamples > 0) AS connectionsMax,
          maxIf(points.maxConnections, points.maxConnectionsSamples > 0) AS maxConnections,
          max(points.t) AS lastSeen
        FROM (SELECT
          metrics_gauge.Attributes['supabase_project_ref'] AS projectRef,
          metrics_gauge.TimeUnix AS t,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'node_memory_MemTotal_bytes') AS memTotal,
          maxIf(metrics_gauge.Value, metrics_gauge.MetricName = 'node_memory_MemAvailable_bytes') AS memAvailable,
          countIf(metrics_gauge.MetricName = 'node_memory_MemAvailable_bytes') AS memAvailableSamples,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'node_filesystem_size_bytes' AND metrics_gauge.Attributes['mountpoint'] = '/data')) AS diskSize,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'node_filesystem_avail_bytes' AND metrics_gauge.Attributes['mountpoint'] = '/data')) AS diskAvailable,
          countIf((metrics_gauge.MetricName = 'node_filesystem_avail_bytes' AND metrics_gauge.Attributes['mountpoint'] = '/data')) AS diskAvailableSamples,
          sumIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'pg_database_size_bytes' AND metrics_gauge.Attributes['datname'] NOT IN ('template0', 'template1'))) AS dbSize,
          countIf((metrics_gauge.MetricName = 'pg_database_size_bytes' AND metrics_gauge.Attributes['datname'] NOT IN ('template0', 'template1'))) AS dbSizeSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pg_stat_database_num_backends') AS backends,
          countIf(metrics_gauge.MetricName = 'pg_stat_database_num_backends') AS backendSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pgbouncer_used_clients') AS poolerClients,
          countIf(metrics_gauge.MetricName = 'pgbouncer_used_clients') AS poolerSamples,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'max_connections_connection_count' AND metrics_gauge.Attributes['service_type'] = 'postgresql')) AS maxConnections,
          countIf((metrics_gauge.MetricName = 'max_connections_connection_count' AND metrics_gauge.Attributes['service_type'] = 'postgresql')) AS maxConnectionsSamples,
          maxIf(metrics_gauge.Value, (metrics_gauge.MetricName = 'auth_users_user_count' AND metrics_gauge.Value >= 0)) AS authUsers,
          countIf((metrics_gauge.MetricName = 'auth_users_user_count' AND metrics_gauge.Value >= 0)) AS authSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pgrst_db_pool_max') AS postgrestPoolMax,
          countIf(metrics_gauge.MetricName = 'pgrst_db_pool_max') AS postgrestPoolMaxSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pgrst_db_pool_available') AS postgrestPoolAvailable,
          countIf(metrics_gauge.MetricName = 'pgrst_db_pool_available') AS postgrestPoolAvailableSamples,
          sumIf(metrics_gauge.Value, metrics_gauge.MetricName = 'pgrst_db_pool_waiting') AS postgrestPoolWaiting,
          countIf(metrics_gauge.MetricName = 'pgrst_db_pool_waiting') AS postgrestPoolWaitingSamples
        FROM metrics_gauge
        WHERE metrics_gauge.OrgId = 'org_sql_catalog'
          AND metrics_gauge.MetricName IN ('node_memory_MemTotal_bytes', 'node_memory_MemAvailable_bytes', 'node_filesystem_size_bytes', 'node_filesystem_avail_bytes', 'pg_database_size_bytes', 'pg_stat_database_num_backends', 'pgbouncer_used_clients', 'max_connections_connection_count', 'auth_users_user_count', 'pgrst_db_pool_max', 'pgrst_db_pool_available', 'pgrst_db_pool_waiting')
          AND metrics_gauge.Attributes['supabase_project_ref'] != ''
          AND metrics_gauge.TimeUnix >= '2026-01-01 10:30:00'
          AND metrics_gauge.TimeUnix <= '2026-01-03 14:15:00'
        GROUP BY projectRef, t) AS points
        GROUP BY projectRef
        ORDER BY projectRef ASC
        LIMIT 1000
        FORMAT JSON

-- builder:supabase-infra:supabaseProjectRateSeriesSQL:default
SELECT
          toStartOfInterval(deltas.t, INTERVAL 300 SECOND) AS bucket,
          if(1 - (sumIf(deltas.delta, (deltas.metricName = 'node_cpu_seconds_total' AND deltas.mode = 'idle')) / nullIf(sumIf(deltas.delta, deltas.metricName = 'node_cpu_seconds_total'), 0)) < 0, 0, 1 - (sumIf(deltas.delta, (deltas.metricName = 'node_cpu_seconds_total' AND deltas.mode = 'idle')) / nullIf(sumIf(deltas.delta, deltas.metricName = 'node_cpu_seconds_total'), 0))) AS cpu,
          sumIf(deltas.delta, deltas.metricName = 'pg_stat_database_xact_commit_total') / nullIf(min(least(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)) + 300, toUnixTimestamp(toDateTime('2026-01-03 14:15:00'))) - greatest(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)), toUnixTimestamp(toDateTime('2026-01-01 10:30:00')))) * greatest(1 - least(sumIf(deltas.isFirst, deltas.metricName = 'pg_stat_database_xact_commit_total'), 1), 0), 0) AS commitsPerSecond,
          sumIf(deltas.delta, deltas.metricName = 'pg_stat_database_xact_rollback_total') / nullIf(min(least(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)) + 300, toUnixTimestamp(toDateTime('2026-01-03 14:15:00'))) - greatest(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)), toUnixTimestamp(toDateTime('2026-01-01 10:30:00')))) * greatest(1 - least(sumIf(deltas.isFirst, deltas.metricName = 'pg_stat_database_xact_rollback_total'), 1), 0), 0) AS rollbacksPerSecond,
          sumIf(deltas.delta, deltas.metricName = 'pg_stat_database_blks_hit_total') / nullIf(sumIf(deltas.delta, deltas.metricName IN ('pg_stat_database_blks_hit_total', 'pg_stat_database_blks_read_total')), 0) AS cacheHitRatio,
          sumIf(deltas.delta, (deltas.metricName = 'node_network_receive_bytes_total' AND deltas.device != 'lo')) / nullIf(min(least(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)) + 300, toUnixTimestamp(toDateTime('2026-01-03 14:15:00'))) - greatest(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)), toUnixTimestamp(toDateTime('2026-01-01 10:30:00')))) * greatest(1 - least(sumIf(deltas.isFirst, (deltas.metricName = 'node_network_receive_bytes_total' AND deltas.device != 'lo')), 1), 0), 0) AS networkRxPerSecond,
          sumIf(deltas.delta, (deltas.metricName = 'node_network_transmit_bytes_total' AND deltas.device != 'lo')) / nullIf(min(least(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)) + 300, toUnixTimestamp(toDateTime('2026-01-03 14:15:00'))) - greatest(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)), toUnixTimestamp(toDateTime('2026-01-01 10:30:00')))) * greatest(1 - least(sumIf(deltas.isFirst, (deltas.metricName = 'node_network_transmit_bytes_total' AND deltas.device != 'lo')), 1), 0), 0) AS networkTxPerSecond,
          sumIf(deltas.delta, deltas.metricName = 'node_disk_read_bytes_total') / nullIf(min(least(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)) + 300, toUnixTimestamp(toDateTime('2026-01-03 14:15:00'))) - greatest(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)), toUnixTimestamp(toDateTime('2026-01-01 10:30:00')))) * greatest(1 - least(sumIf(deltas.isFirst, deltas.metricName = 'node_disk_read_bytes_total'), 1), 0), 0) AS diskReadPerSecond,
          sumIf(deltas.delta, deltas.metricName = 'node_disk_written_bytes_total') / nullIf(min(least(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)) + 300, toUnixTimestamp(toDateTime('2026-01-03 14:15:00'))) - greatest(toUnixTimestamp(toStartOfInterval(deltas.t, INTERVAL 300 SECOND)), toUnixTimestamp(toDateTime('2026-01-01 10:30:00')))) * greatest(1 - least(sumIf(deltas.isFirst, deltas.metricName = 'node_disk_written_bytes_total'), 1), 0), 0) AS diskWritePerSecond
        FROM (SELECT
          metrics_sum.Attributes['supabase_project_ref'] AS projectRef,
          metrics_sum.TimeUnix AS t,
          metrics_sum.MetricName AS metricName,
          metrics_sum.Attributes['mode'] AS mode,
          metrics_sum.Attributes['device'] AS device,
          multiIf(lagInFrame(metrics_sum.TimeUnix, 1, metrics_sum.TimeUnix) OVER (PARTITION BY metrics_sum.MetricName, cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) ORDER BY metrics_sum.TimeUnix ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) = metrics_sum.TimeUnix, 1, 0) AS isFirst,
          multiIf(AggregationTemporality = 1, metrics_sum.Value, metrics_sum.Value < lagInFrame(metrics_sum.Value, 1, metrics_sum.Value) OVER (PARTITION BY metrics_sum.MetricName, cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) ORDER BY metrics_sum.TimeUnix ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW), metrics_sum.Value, (metrics_sum.StartTimeUnix > lagInFrame(metrics_sum.TimeUnix, 1, metrics_sum.TimeUnix) OVER (PARTITION BY metrics_sum.MetricName, cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) ORDER BY metrics_sum.TimeUnix ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW) AND metrics_sum.StartTimeUnix < metrics_sum.TimeUnix), metrics_sum.Value, metrics_sum.Value - lagInFrame(metrics_sum.Value, 1, metrics_sum.Value) OVER (PARTITION BY metrics_sum.MetricName, cityHash64(mapKeys(metrics_sum.Attributes), mapValues(metrics_sum.Attributes)), cityHash64(mapKeys(metrics_sum.ResourceAttributes), mapValues(metrics_sum.ResourceAttributes)) ORDER BY metrics_sum.TimeUnix ASC ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)) AS delta
        FROM metrics_sum
        WHERE metrics_sum.OrgId = 'org_sql_catalog'
          AND metrics_sum.MetricName IN ('node_cpu_seconds_total', 'pg_stat_database_xact_commit_total', 'pg_stat_database_xact_rollback_total', 'pg_stat_database_blks_hit_total', 'pg_stat_database_blks_read_total', 'node_network_receive_bytes_total', 'node_network_transmit_bytes_total', 'node_disk_read_bytes_total', 'node_disk_written_bytes_total')
          AND metrics_sum.Attributes['supabase_project_ref'] = 'abcdefghijklmnopqrst'
          AND metrics_sum.TimeUnix >= '2026-01-01 10:30:00' - INTERVAL 120 SECOND
          AND metrics_sum.TimeUnix <= '2026-01-03 14:15:00') AS deltas
        WHERE deltas.t >= '2026-01-01 10:30:00'
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:supabase-insights:supabaseApiTopPathsSQL:default
SELECT
          logs.LogAttributes['request.method'] AS method,
          extract(logs.LogAttributes['request.path'], '^[^?#]*') AS path,
          count() AS requests,
          countIf(toUInt16OrZero(logs.LogAttributes['response.status_code']) BETWEEN 500 AND 599) AS errors5xx,
          ifNull(ifNotFinite(quantile(0.95)(toFloat64OrNull(logs.LogAttributes['response.origin_time'])), 0), 0) AS p95OriginMs
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'supabase'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['supabase.project.ref'] = 'abcdefghijklmnopqrst'
          AND logs.LogAttributes['supabase.log.source'] = 'edge_logs'
        GROUP BY method, path
        ORDER BY requests DESC, method ASC, path ASC
        LIMIT 10
        FORMAT JSON

-- builder:supabase-insights:supabaseApiTrafficSeriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(logs.TimestampTime, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          countIf(toUInt16OrZero(logs.LogAttributes['response.status_code']) BETWEEN 200 AND 299) AS status2xx,
          countIf(toUInt16OrZero(logs.LogAttributes['response.status_code']) BETWEEN 300 AND 399) AS status3xx,
          countIf(toUInt16OrZero(logs.LogAttributes['response.status_code']) BETWEEN 400 AND 499) AS status4xx,
          countIf(toUInt16OrZero(logs.LogAttributes['response.status_code']) BETWEEN 500 AND 599) AS status5xx
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'supabase'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['supabase.project.ref'] = 'abcdefghijklmnopqrst'
          AND logs.LogAttributes['supabase.log.source'] = 'edge_logs'
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:supabase-insights:supabaseApiTrafficTotalsSQL:default
SELECT
          count() AS requests,
          countIf(toUInt16OrZero(logs.LogAttributes['response.status_code']) BETWEEN 500 AND 599) AS errors5xx,
          ifNull(ifNotFinite(quantile(0.95)(toFloat64OrNull(logs.LogAttributes['response.origin_time'])), 0), 0) AS p95OriginMs
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'supabase'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['supabase.project.ref'] = 'abcdefghijklmnopqrst'
          AND logs.LogAttributes['supabase.log.source'] = 'edge_logs'
        FORMAT JSON

-- builder:supabase-insights:supabaseLogIssuesSQL:org
SELECT
          records.projectRef AS projectRef,
          records.source AS source,
          records.message AS message,
          count() AS count,
          max(records.t) AS lastSeen,
          max(records.severity) AS maxSeverity
        FROM (SELECT
          logs.ResourceAttributes['supabase.project.ref'] AS projectRef,
          logs.LogAttributes['supabase.log.source'] AS source,
          leftUTF8(replaceRegexpAll(multiIf(logs.LogAttributes['supabase.log.source'] = 'edge_logs', concat(logs.LogAttributes['request.method'], ' ', extract(logs.LogAttributes['request.path'], '^[^?#]*'), ' ', logs.LogAttributes['response.status_code']), logs.LogAttributes['msg'] != '', logs.LogAttributes['msg'], logs.Body), '[0-9]+', '0'), 200) AS message,
          logs.Timestamp AS t,
          logs.SeverityNumber AS severity
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'supabase'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.SeverityNumber >= 13
          AND logs.ResourceAttributes['supabase.project.ref'] != '') AS records
        GROUP BY projectRef, source, message
        ORDER BY count DESC, lastSeen DESC
        LIMIT 20
        FORMAT JSON

-- builder:supabase-insights:supabaseLogIssuesSQL:project
SELECT
          records.projectRef AS projectRef,
          records.source AS source,
          records.message AS message,
          count() AS count,
          max(records.t) AS lastSeen,
          max(records.severity) AS maxSeverity
        FROM (SELECT
          logs.ResourceAttributes['supabase.project.ref'] AS projectRef,
          logs.LogAttributes['supabase.log.source'] AS source,
          leftUTF8(replaceRegexpAll(multiIf(logs.LogAttributes['supabase.log.source'] = 'edge_logs', concat(logs.LogAttributes['request.method'], ' ', extract(logs.LogAttributes['request.path'], '^[^?#]*'), ' ', logs.LogAttributes['response.status_code']), logs.LogAttributes['msg'] != '', logs.LogAttributes['msg'], logs.Body), '[0-9]+', '0'), 200) AS message,
          logs.Timestamp AS t,
          logs.SeverityNumber AS severity
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'supabase'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.SeverityNumber >= 13
          AND logs.ResourceAttributes['supabase.project.ref'] = 'abcdefghijklmnopqrst') AS records
        GROUP BY projectRef, source, message
        ORDER BY count DESC, lastSeen DESC
        LIMIT 20
        FORMAT JSON

-- builder:supabase-insights:supabaseLogsProjectsSummarySQL:default
SELECT
          logs.ResourceAttributes['supabase.project.ref'] AS projectRef,
          countIf(logs.LogAttributes['supabase.log.source'] = 'edge_logs') AS requests,
          ifNull(ifNotFinite(countIf(logs.LogAttributes['supabase.log.source'] = 'edge_logs') * 60 / greatest(toUnixTimestamp(toDateTime('2026-01-03 14:15:00')) - toUnixTimestamp(toDateTime('2026-01-01 10:30:00')), 1), 0), 0) AS requestsPerMinute,
          countIf((logs.LogAttributes['supabase.log.source'] = 'edge_logs' AND toUInt16OrZero(logs.LogAttributes['response.status_code']) BETWEEN 500 AND 599)) AS errors5xx,
          countIf(logs.SeverityNumber >= 13) AS issueCount,
          max(logs.Timestamp) AS lastSeen
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'supabase'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['supabase.project.ref'] != ''
        GROUP BY projectRef
        ORDER BY projectRef ASC
        LIMIT 1000
        FORMAT JSON

-- builder:supabase-insights:supabaseProjectCallerSeriesSQL:default
SELECT
          traces.ServiceName AS serviceName,
          formatDateTime(toStartOfInterval(traces.Timestamp, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          count() AS calls
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.SpanKind = 'Client'
          AND ((((traces.SpanAttributes['server.address'] = concat('abcdefghijklmnopqrst', '.supabase.co') OR traces.SpanAttributes['net.peer.name'] = concat('abcdefghijklmnopqrst', '.supabase.co')) OR traces.SpanAttributes['http.host'] = concat('abcdefghijklmnopqrst', '.supabase.co')) OR domain(coalesce(nullIf(traces.SpanAttributes['url.full'], ''), traces.SpanAttributes['http.url'])) = concat('abcdefghijklmnopqrst', '.supabase.co')) OR (coalesce(nullIf(traces.SpanAttributes['db.system.name'], ''), traces.SpanAttributes['db.system']) = 'postgresql' AND (coalesce(nullIf(traces.SpanAttributes['server.address'], ''), traces.SpanAttributes['net.peer.name']) = concat('db.', 'abcdefghijklmnopqrst', '.supabase.co') OR (coalesce(nullIf(traces.SpanAttributes['server.address'], ''), traces.SpanAttributes['net.peer.name']) LIKE '%.pooler.supabase.com' AND traces.SpanAttributes['db.user'] LIKE concat('%.', 'abcdefghijklmnopqrst')))))
          AND traces.ServiceName IN (SELECT
          callers.serviceName AS serviceName
        FROM (SELECT
          traces.ServiceName AS serviceName,
          count() AS calls
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.SpanKind = 'Client'
          AND ((((traces.SpanAttributes['server.address'] = concat('abcdefghijklmnopqrst', '.supabase.co') OR traces.SpanAttributes['net.peer.name'] = concat('abcdefghijklmnopqrst', '.supabase.co')) OR traces.SpanAttributes['http.host'] = concat('abcdefghijklmnopqrst', '.supabase.co')) OR domain(coalesce(nullIf(traces.SpanAttributes['url.full'], ''), traces.SpanAttributes['http.url'])) = concat('abcdefghijklmnopqrst', '.supabase.co')) OR (coalesce(nullIf(traces.SpanAttributes['db.system.name'], ''), traces.SpanAttributes['db.system']) = 'postgresql' AND (coalesce(nullIf(traces.SpanAttributes['server.address'], ''), traces.SpanAttributes['net.peer.name']) = concat('db.', 'abcdefghijklmnopqrst', '.supabase.co') OR (coalesce(nullIf(traces.SpanAttributes['server.address'], ''), traces.SpanAttributes['net.peer.name']) LIKE '%.pooler.supabase.com' AND traces.SpanAttributes['db.user'] LIKE concat('%.', 'abcdefghijklmnopqrst')))))
        GROUP BY serviceName
        ORDER BY calls DESC, serviceName ASC
        LIMIT 100) AS callers)
        GROUP BY serviceName, bucket
        ORDER BY serviceName ASC, bucket ASC
        LIMIT 10000
        FORMAT JSON

-- builder:supabase-insights:supabaseProjectCallersSQL:default
SELECT
          spans.serviceName AS serviceName,
          count() AS calls,
          ifNull(ifNotFinite(count() * 60 / greatest(toUnixTimestamp(toDateTime('2026-01-03 14:15:00')) - toUnixTimestamp(toDateTime('2026-01-01 10:30:00')), 1), 0), 0) AS callsPerMinute,
          sum(spans.failed) AS errors,
          ifNull(ifNotFinite(sum(spans.failed) / count(), 0), 0) AS errorRate,
          ifNull(ifNotFinite(quantile(0.95)(spans.duration) / 1000000, 0), 0) AS p95DurationMs,
          countIf((spans.isPostgres = 0 AND spans.path LIKE '/rest/%')) AS rest,
          countIf((spans.isPostgres = 0 AND spans.path LIKE '/auth/%')) AS auth,
          countIf((spans.isPostgres = 0 AND spans.path LIKE '/storage/%')) AS storage,
          countIf((spans.isPostgres = 0 AND spans.path LIKE '/realtime/%')) AS realtime,
          countIf((spans.isPostgres = 0 AND spans.path LIKE '/functions/%')) AS functions,
          countIf(spans.isPostgres = 1) AS postgres,
          countIf((spans.isPostgres = 0 AND NOT (match(spans.path, '^/(rest|auth|storage|realtime|functions)/')))) AS other
        FROM (SELECT
          traces.ServiceName AS serviceName,
          traces.Duration AS duration,
          if(traces.StatusCode = 'Error', 1, 0) AS failed,
          if(coalesce(nullIf(traces.SpanAttributes['db.system.name'], ''), traces.SpanAttributes['db.system']) = 'postgresql', 1, 0) AS isPostgres,
          if(traces.SpanAttributes['url.path'] != '', traces.SpanAttributes['url.path'], path(coalesce(nullIf(traces.SpanAttributes['url.full'], ''), traces.SpanAttributes['http.url']))) AS path
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.SpanKind = 'Client'
          AND ((((traces.SpanAttributes['server.address'] = concat('abcdefghijklmnopqrst', '.supabase.co') OR traces.SpanAttributes['net.peer.name'] = concat('abcdefghijklmnopqrst', '.supabase.co')) OR traces.SpanAttributes['http.host'] = concat('abcdefghijklmnopqrst', '.supabase.co')) OR domain(coalesce(nullIf(traces.SpanAttributes['url.full'], ''), traces.SpanAttributes['http.url'])) = concat('abcdefghijklmnopqrst', '.supabase.co')) OR (coalesce(nullIf(traces.SpanAttributes['db.system.name'], ''), traces.SpanAttributes['db.system']) = 'postgresql' AND (coalesce(nullIf(traces.SpanAttributes['server.address'], ''), traces.SpanAttributes['net.peer.name']) = concat('db.', 'abcdefghijklmnopqrst', '.supabase.co') OR (coalesce(nullIf(traces.SpanAttributes['server.address'], ''), traces.SpanAttributes['net.peer.name']) LIKE '%.pooler.supabase.com' AND traces.SpanAttributes['db.user'] LIKE concat('%.', 'abcdefghijklmnopqrst')))))) AS spans
        GROUP BY serviceName
        ORDER BY calls DESC, serviceName ASC
        LIMIT 100
        FORMAT JSON

-- builder:vercel-ai-gateway:vercelAiGatewayByModelSQL:default
SELECT
          if(traces.SpanAttributes['gen_ai.response.model'] != '', traces.SpanAttributes['gen_ai.response.model'], traces.SpanAttributes['gen_ai.request.model']) AS model,
          any(traces.SpanAttributes['vercel.ai_gateway.provider']) AS provider,
          count() AS requests,
          sumIf(toFloat64OrZero(traces.SpanAttributes['vercel.ai_gateway.cost.total']), traces.SpanAttributes['vercel.ai_gateway.cost.currency'] IN ('', 'USD')) AS costUsd,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.input_tokens'])) AS inputTokens,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.output_tokens'])) AS outputTokens,
          countIf(traces.StatusCode = 'Error') AS errors,
          quantile(0.95)(traces.Duration) / 1000000 AS p95DurationMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.ServiceName = 'ai-gateway'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.SpanKind = 'Server'
          AND traces.ResourceAttributes['service.namespace'] = 'vercel'
        GROUP BY model
        ORDER BY costUsd DESC, requests DESC
        LIMIT 50
        FORMAT JSON

-- builder:vercel-ai-gateway:vercelAiGatewayByProjectSQL:default
SELECT
          traces.SpanAttributes['vercel.project.id'] AS projectId,
          count() AS requests,
          sumIf(toFloat64OrZero(traces.SpanAttributes['vercel.ai_gateway.cost.total']), traces.SpanAttributes['vercel.ai_gateway.cost.currency'] IN ('', 'USD')) AS costUsd,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.input_tokens'])) AS inputTokens,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.output_tokens'])) AS outputTokens,
          countIf(traces.StatusCode = 'Error') AS errors
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.ServiceName = 'ai-gateway'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.SpanKind = 'Server'
          AND traces.ResourceAttributes['service.namespace'] = 'vercel'
        GROUP BY projectId
        ORDER BY costUsd DESC, requests DESC
        LIMIT 200
        FORMAT JSON

-- builder:vercel-ai-gateway:vercelAiGatewaySummarySQL:default
SELECT
          count() AS requests,
          sumIf(toFloat64OrZero(traces.SpanAttributes['vercel.ai_gateway.cost.total']), traces.SpanAttributes['vercel.ai_gateway.cost.currency'] IN ('', 'USD')) AS costUsd,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.input_tokens'])) AS inputTokens,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.output_tokens'])) AS outputTokens,
          countIf(traces.StatusCode = 'Error') AS errors,
          quantile(0.5)(traces.Duration) / 1000000 AS p50DurationMs,
          quantile(0.95)(traces.Duration) / 1000000 AS p95DurationMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.ServiceName = 'ai-gateway'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.SpanKind = 'Server'
          AND traces.ResourceAttributes['service.namespace'] = 'vercel'
        FORMAT JSON

-- builder:vercel-ai-gateway:vercelAiGatewaySummarySQL:project
SELECT
          count() AS requests,
          sumIf(toFloat64OrZero(traces.SpanAttributes['vercel.ai_gateway.cost.total']), traces.SpanAttributes['vercel.ai_gateway.cost.currency'] IN ('', 'USD')) AS costUsd,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.input_tokens'])) AS inputTokens,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.output_tokens'])) AS outputTokens,
          countIf(traces.StatusCode = 'Error') AS errors,
          quantile(0.5)(traces.Duration) / 1000000 AS p50DurationMs,
          quantile(0.95)(traces.Duration) / 1000000 AS p95DurationMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.ServiceName = 'ai-gateway'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.SpanKind = 'Server'
          AND traces.ResourceAttributes['service.namespace'] = 'vercel'
          AND traces.SpanAttributes['vercel.project.id'] = 'prj_sql_catalog'
        FORMAT JSON

-- builder:vercel-ai-gateway:vercelAiGatewayTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(traces.Timestamp, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          count() AS requests,
          sumIf(toFloat64OrZero(traces.SpanAttributes['vercel.ai_gateway.cost.total']), traces.SpanAttributes['vercel.ai_gateway.cost.currency'] IN ('', 'USD')) AS costUsd,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.input_tokens'])) AS inputTokens,
          sum(toFloat64OrZero(traces.SpanAttributes['gen_ai.usage.output_tokens'])) AS outputTokens,
          countIf(traces.StatusCode = 'Error') AS errors
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.ServiceName = 'ai-gateway'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND traces.SpanKind = 'Server'
          AND traces.ResourceAttributes['service.namespace'] = 'vercel'
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-event-drains:vercelSpeedInsightsSQL:device
SELECT
          logs.LogAttributes['vercel.device.type'] AS key,
          logs.LogAttributes['vercel.speed_insights.metric'] AS metric,
          ifNull(ifNotFinite(quantile(0.75)(toFloat64OrZero(logs.LogAttributes['vercel.speed_insights.value'])), 0), 0) AS p75,
          count() AS samples
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-speed-insights'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
          AND logs.LogAttributes['vercel.speed_insights.metric'] != ''
        GROUP BY key, metric
        ORDER BY samples DESC
        LIMIT 200
        FORMAT JSON

-- builder:vercel-event-drains:vercelSpeedInsightsSQL:metric
SELECT
          '' AS key,
          logs.LogAttributes['vercel.speed_insights.metric'] AS metric,
          ifNull(ifNotFinite(quantile(0.75)(toFloat64OrZero(logs.LogAttributes['vercel.speed_insights.value'])), 0), 0) AS p75,
          count() AS samples
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-speed-insights'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.LogAttributes['vercel.speed_insights.metric'] != ''
        GROUP BY key, metric
        ORDER BY samples DESC
        LIMIT 200
        FORMAT JSON

-- builder:vercel-event-drains:vercelSpeedInsightsSQL:route
SELECT
          if(logs.LogAttributes['vercel.route'] != '', logs.LogAttributes['vercel.route'], logs.LogAttributes['url.path']) AS key,
          logs.LogAttributes['vercel.speed_insights.metric'] AS metric,
          ifNull(ifNotFinite(quantile(0.75)(toFloat64OrZero(logs.LogAttributes['vercel.speed_insights.value'])), 0), 0) AS p75,
          count() AS samples
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-speed-insights'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
          AND logs.LogAttributes['vercel.speed_insights.metric'] != ''
        GROUP BY key, metric
        ORDER BY samples DESC
        LIMIT 200
        FORMAT JSON

-- builder:vercel-event-drains:vercelWebAnalyticsSummarySQL:default
SELECT
          countIf(logs.LogAttributes['vercel.web_analytics.event.type'] = 'pageview') AS pageViews,
          uniqIf(logs.LogAttributes['vercel.web_analytics.device_id'], (logs.LogAttributes['vercel.web_analytics.event.type'] = 'pageview' AND logs.LogAttributes['vercel.web_analytics.device_id'] != '')) AS uniqueDevices,
          countIf(logs.LogAttributes['vercel.web_analytics.event.type'] = 'event') AS customEvents
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-web-analytics'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
        FORMAT JSON

-- builder:vercel-event-drains:vercelWebAnalyticsSummarySQL:project
SELECT
          countIf(logs.LogAttributes['vercel.web_analytics.event.type'] = 'pageview') AS pageViews,
          uniqIf(logs.LogAttributes['vercel.web_analytics.device_id'], (logs.LogAttributes['vercel.web_analytics.event.type'] = 'pageview' AND logs.LogAttributes['vercel.web_analytics.device_id'] != '')) AS uniqueDevices,
          countIf(logs.LogAttributes['vercel.web_analytics.event.type'] = 'event') AS customEvents
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-web-analytics'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
        FORMAT JSON

-- builder:vercel-event-drains:vercelWebAnalyticsTopSQL:country
SELECT
          logs.LogAttributes['geo.country.iso_code'] AS value,
          count() AS count,
          uniqIf(logs.LogAttributes['vercel.web_analytics.device_id'], logs.LogAttributes['vercel.web_analytics.device_id'] != '') AS devices
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-web-analytics'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.LogAttributes['vercel.web_analytics.event.type'] = 'pageview'
          AND logs.LogAttributes['geo.country.iso_code'] != ''
        GROUP BY value
        ORDER BY count DESC
        LIMIT 10
        FORMAT JSON

-- builder:vercel-event-drains:vercelWebAnalyticsTopSQL:event
SELECT
          logs.LogAttributes['vercel.web_analytics.event.name'] AS value,
          count() AS count,
          uniqIf(logs.LogAttributes['vercel.web_analytics.device_id'], logs.LogAttributes['vercel.web_analytics.device_id'] != '') AS devices
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-web-analytics'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
          AND logs.LogAttributes['vercel.web_analytics.event.type'] = 'event'
          AND logs.LogAttributes['vercel.web_analytics.event.name'] != ''
        GROUP BY value
        ORDER BY count DESC
        LIMIT 10
        FORMAT JSON

-- builder:vercel-event-drains:vercelWebAnalyticsTopSQL:page
SELECT
          logs.LogAttributes['url.path'] AS value,
          count() AS count,
          uniqIf(logs.LogAttributes['vercel.web_analytics.device_id'], logs.LogAttributes['vercel.web_analytics.device_id'] != '') AS devices
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-web-analytics'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.LogAttributes['vercel.web_analytics.event.type'] = 'pageview'
          AND logs.LogAttributes['url.path'] != ''
        GROUP BY value
        ORDER BY count DESC
        LIMIT 10
        FORMAT JSON

-- builder:vercel-event-drains:vercelWebAnalyticsTopSQL:referrer
SELECT
          logs.LogAttributes['http.request.header.referer'] AS value,
          count() AS count,
          uniqIf(logs.LogAttributes['vercel.web_analytics.device_id'], logs.LogAttributes['vercel.web_analytics.device_id'] != '') AS devices
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.ServiceName = 'vercel-web-analytics'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.LogAttributes['vercel.web_analytics.event.type'] = 'pageview'
          AND logs.LogAttributes['http.request.header.referer'] != ''
        GROUP BY value
        ORDER BY count DESC
        LIMIT 10
        FORMAT JSON

-- builder:vercel-functions:vercelFunctionRoutesSQL:default
SELECT
          t.route AS route,
          sum(t.traceInvocations) AS invocations,
          sum(t.traceColdStarts) AS coldStarts,
          ifNull(ifNotFinite(quantile(0.95)(t.invokeMs), 0), 0) AS p95DurationMs,
          quantile(0.5)(t.initMs) AS initP50Ms,
          quantile(0.95)(t.initMs) AS initP95Ms
        FROM (SELECT
          traces.TraceId AS traceId,
          anyIf(traces.SpanAttributes['http.route'], traces.ServiceName = 'vercel.edge-network') AS route,
          countIf(traces.SpanName = 'Invoke Function') AS traceInvocations,
          countIf(traces.SpanName = 'Start VM') AS traceColdStarts,
          maxIf(traces.Duration, traces.SpanName = 'Invoke Function') / 1000000 AS invokeMs,
          nullIf(sumIf(traces.Duration, traces.SpanName IN ('Start VM', 'Spawn Node.js', 'Init User Code')), 0) / 1000000 AS initMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND mapContains(traces.ResourceAttributes, 'vercel.projectId')
          AND traces.ResourceAttributes['vercel.projectId'] = 'prj_sql_catalog'
          AND (((traces.ServiceName = 'vercel.edge-network' AND traces.SpanKind = 'Server') AND traces.SpanAttributes['http.response.status_code'] != '') OR (((mapContains(traces.ResourceAttributes, 'maple_vercel.platform_service') AND traces.ResourceAttributes['maple_vercel.platform_service'] = 'vercel.serverless-runtime') AND traces.SpanKind = 'Server') AND traces.SpanName IN ('Invoke Function', 'Start VM', 'Spawn Node.js', 'Init User Code')))
        GROUP BY traceId) AS t
        WHERE t.traceInvocations > 0
        GROUP BY route
        ORDER BY invocations DESC
        LIMIT 50
        FORMAT JSON

-- builder:vercel-functions:vercelFunctionRouteTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(t.startedAt, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          sum(t.traceInvocations) AS invocations,
          sum(t.traceColdStarts) AS coldStarts,
          ifNull(ifNotFinite(quantile(0.5)(t.invokeMs), 0), 0) AS p50DurationMs,
          ifNull(ifNotFinite(quantile(0.95)(t.invokeMs), 0), 0) AS p95DurationMs,
          ifNull(ifNotFinite(quantile(0.5)(t.initMs), 0), 0) AS initP50Ms,
          ifNull(ifNotFinite(quantile(0.95)(t.initMs), 0), 0) AS initP95Ms
        FROM (SELECT
          traces.TraceId AS traceId,
          min(traces.Timestamp) AS startedAt,
          anyIf(traces.SpanAttributes['http.route'], traces.ServiceName = 'vercel.edge-network') AS route,
          countIf(traces.SpanName = 'Invoke Function') AS traceInvocations,
          countIf(traces.SpanName = 'Start VM') AS traceColdStarts,
          countIf((traces.SpanKind = 'Client' AND if(traces.SpanAttributes['server.address'] != '', traces.SpanAttributes['server.address'], traces.SpanAttributes['http.host']) = '')) AS hostCalls,
          maxIf(traces.Duration, traces.SpanName = 'Invoke Function') / 1000000 AS invokeMs,
          nullIf(sumIf(traces.Duration, traces.SpanName IN ('Start VM', 'Spawn Node.js', 'Init User Code')), 0) / 1000000 AS initMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND mapContains(traces.ResourceAttributes, 'vercel.projectId')
          AND traces.ResourceAttributes['vercel.projectId'] = 'prj_sql_catalog'
          AND (((traces.ServiceName = 'vercel.edge-network' AND traces.SpanKind = 'Server') AND traces.SpanAttributes['http.response.status_code'] != '') OR (((mapContains(traces.ResourceAttributes, 'maple_vercel.platform_service') AND traces.ResourceAttributes['maple_vercel.platform_service'] = 'vercel.serverless-runtime') AND traces.SpanKind = 'Server') AND traces.SpanName IN ('Invoke Function', 'Start VM', 'Spawn Node.js', 'Init User Code')))
        GROUP BY traceId) AS t
        WHERE t.traceInvocations > 0
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-functions:vercelFunctionRouteTimeseriesSQL:route and host
SELECT
          formatDateTime(toStartOfInterval(t.startedAt, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          sum(t.traceInvocations) AS invocations,
          sum(t.traceColdStarts) AS coldStarts,
          ifNull(ifNotFinite(quantile(0.5)(t.invokeMs), 0), 0) AS p50DurationMs,
          ifNull(ifNotFinite(quantile(0.95)(t.invokeMs), 0), 0) AS p95DurationMs,
          ifNull(ifNotFinite(quantile(0.5)(t.initMs), 0), 0) AS initP50Ms,
          ifNull(ifNotFinite(quantile(0.95)(t.initMs), 0), 0) AS initP95Ms
        FROM (SELECT
          traces.TraceId AS traceId,
          min(traces.Timestamp) AS startedAt,
          anyIf(traces.SpanAttributes['http.route'], traces.ServiceName = 'vercel.edge-network') AS route,
          countIf(traces.SpanName = 'Invoke Function') AS traceInvocations,
          countIf(traces.SpanName = 'Start VM') AS traceColdStarts,
          countIf((traces.SpanKind = 'Client' AND if(traces.SpanAttributes['server.address'] != '', traces.SpanAttributes['server.address'], traces.SpanAttributes['http.host']) = 'api.stripe.com')) AS hostCalls,
          maxIf(traces.Duration, traces.SpanName = 'Invoke Function') / 1000000 AS invokeMs,
          nullIf(sumIf(traces.Duration, traces.SpanName IN ('Start VM', 'Spawn Node.js', 'Init User Code')), 0) / 1000000 AS initMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND mapContains(traces.ResourceAttributes, 'vercel.projectId')
          AND traces.ResourceAttributes['vercel.projectId'] = 'prj_sql_catalog'
          AND (((traces.ServiceName = 'vercel.edge-network' AND traces.SpanKind = 'Server') AND traces.SpanAttributes['http.response.status_code'] != '') OR (((mapContains(traces.ResourceAttributes, 'maple_vercel.platform_service') AND traces.ResourceAttributes['maple_vercel.platform_service'] = 'vercel.serverless-runtime') AND traces.SpanKind = 'Server') AND traces.SpanName IN ('Invoke Function', 'Start VM', 'Spawn Node.js', 'Init User Code')) OR (((mapContains(traces.ResourceAttributes, 'maple_vercel.platform_service') AND traces.ResourceAttributes['maple_vercel.platform_service'] = 'vercel.serverless-runtime') AND traces.SpanKind = 'Client') AND if(traces.SpanAttributes['server.address'] != '', traces.SpanAttributes['server.address'], traces.SpanAttributes['http.host']) = 'api.stripe.com'))
        GROUP BY traceId) AS t
        WHERE t.traceInvocations > 0
          AND t.route = '/api/checkout'
          AND t.hostCalls > 0
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-functions:vercelFunctionTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(traces.Timestamp, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          countIf(traces.SpanName = 'Invoke Function') AS invocations,
          countIf(traces.SpanName = 'Start VM') AS coldStarts,
          ifNull(ifNotFinite(quantile(0.5)(nullIf(if(traces.SpanName = 'Invoke Function', traces.Duration, 0), 0)) / 1000000, 0), 0) AS invokeP50Ms,
          ifNull(ifNotFinite(quantile(0.95)(nullIf(if(traces.SpanName = 'Invoke Function', traces.Duration, 0), 0)) / 1000000, 0), 0) AS invokeP95Ms
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.ResourceAttributes, 'maple_vercel.platform_service') AND traces.ResourceAttributes['maple_vercel.platform_service'] = 'vercel.serverless-runtime')
          AND traces.SpanKind = 'Server'
          AND traces.SpanName IN ('Invoke Function', 'Start VM')
          AND traces.ResourceAttributes['vercel.projectId'] != ''
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-functions:vercelFunctionTimeseriesSQL:project
SELECT
          formatDateTime(toStartOfInterval(traces.Timestamp, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          countIf(traces.SpanName = 'Invoke Function') AS invocations,
          countIf(traces.SpanName = 'Start VM') AS coldStarts,
          ifNull(ifNotFinite(quantile(0.5)(nullIf(if(traces.SpanName = 'Invoke Function', traces.Duration, 0), 0)) / 1000000, 0), 0) AS invokeP50Ms,
          ifNull(ifNotFinite(quantile(0.95)(nullIf(if(traces.SpanName = 'Invoke Function', traces.Duration, 0), 0)) / 1000000, 0), 0) AS invokeP95Ms
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.ResourceAttributes, 'maple_vercel.platform_service') AND traces.ResourceAttributes['maple_vercel.platform_service'] = 'vercel.serverless-runtime')
          AND traces.SpanKind = 'Server'
          AND traces.SpanName IN ('Invoke Function', 'Start VM')
          AND traces.ResourceAttributes['vercel.projectId'] = 'prj_sql_catalog'
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-functions:vercelProjectDependenciesSQL:default
SELECT
          if(traces.SpanAttributes['server.address'] != '', traces.SpanAttributes['server.address'], traces.SpanAttributes['http.host']) AS host,
          count() AS calls,
          countIf((traces.StatusCode = 'Error' OR toInt32OrZero(traces.SpanAttributes['http.status_code']) >= 500 OR toInt32OrZero(traces.SpanAttributes['http.status_code']) < 0)) AS errors,
          ifNull(ifNotFinite(quantile(0.5)(traces.Duration) / 1000000, 0), 0) AS p50DurationMs,
          ifNull(ifNotFinite(quantile(0.95)(traces.Duration) / 1000000, 0), 0) AS p95DurationMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.ResourceAttributes, 'maple_vercel.platform_service') AND traces.ResourceAttributes['maple_vercel.platform_service'] = 'vercel.serverless-runtime')
          AND traces.SpanKind = 'Client'
          AND traces.ResourceAttributes['vercel.projectId'] = 'prj_sql_catalog'
          AND (traces.SpanAttributes['server.address'] != '' OR traces.SpanAttributes['http.host'] != '')
        GROUP BY host
        ORDER BY calls DESC
        LIMIT 50
        FORMAT JSON

-- builder:vercel-functions:vercelProjectFunctionsSQL:default
SELECT
          traces.ResourceAttributes['vercel.projectId'] AS projectId,
          anyIf(traces.ServiceName, traces.SpanName = 'Invoke Function') AS serviceName,
          countIf(traces.SpanName = 'Invoke Function') AS invocations,
          countIf(traces.SpanName = 'Start VM') AS coldStarts,
          max(traces.Timestamp) AS lastSeen
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND (mapContains(traces.ResourceAttributes, 'maple_vercel.platform_service') AND traces.ResourceAttributes['maple_vercel.platform_service'] = 'vercel.serverless-runtime')
          AND traces.SpanKind = 'Server'
          AND traces.SpanName IN ('Invoke Function', 'Start VM')
          AND traces.ResourceAttributes['vercel.projectId'] != ''
        GROUP BY projectId
        LIMIT 1000
        FORMAT JSON

-- builder:vercel-infra:vercelEdgeLatencyTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(traces.Timestamp, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          quantile(0.5)(traces.Duration) / 1000000 AS p50DurationMs,
          quantile(0.95)(traces.Duration) / 1000000 AS p95DurationMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND mapContains(traces.ResourceAttributes, 'vercel.projectId')
          AND traces.ResourceAttributes['vercel.projectId'] != ''
          AND ((traces.ServiceName = 'vercel.edge-network' AND traces.SpanKind = 'Server') AND traces.SpanAttributes['http.response.status_code'] != '')
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-infra:vercelEdgeLatencyTimeseriesSQL:project
SELECT
          formatDateTime(toStartOfInterval(traces.Timestamp, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          quantile(0.5)(traces.Duration) / 1000000 AS p50DurationMs,
          quantile(0.95)(traces.Duration) / 1000000 AS p95DurationMs
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND mapContains(traces.ResourceAttributes, 'vercel.projectId')
          AND traces.ResourceAttributes['vercel.projectId'] = 'prj_sql_catalog'
          AND ((traces.ServiceName = 'vercel.edge-network' AND traces.SpanKind = 'Server') AND traces.SpanAttributes['http.response.status_code'] != '')
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-infra:vercelProjectBreakdownSQL:path
SELECT
          logs.LogAttributes['url.path'] AS key,
          count() AS requests,
          countIf(toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 400 AND 499) AS requests4xx,
          countIf(toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 500 AND 599) AS requests5xx,
          countIf(logs.LogAttributes['vercel.cache'] IN ('HIT', 'STALE', 'PRERENDER')) AS cacheHits,
          countIf(logs.LogAttributes['vercel.cache'] != '') AS cacheLookups,
          sum(toFloat64OrZero(logs.LogAttributes['http.response.body.size'])) AS bytes
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['cloud.provider'] = 'vercel'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
          AND logs.LogAttributes['http.request.method'] != ''
        GROUP BY key
        ORDER BY requests DESC
        LIMIT 50
        FORMAT JSON

-- builder:vercel-infra:vercelProjectBreakdownSQL:region-5xx
SELECT
          logs.LogAttributes['vercel.proxy.region'] AS key,
          count() AS requests,
          countIf(toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 400 AND 499) AS requests4xx,
          countIf(toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 500 AND 599) AS requests5xx,
          countIf(logs.LogAttributes['vercel.cache'] IN ('HIT', 'STALE', 'PRERENDER')) AS cacheHits,
          countIf(logs.LogAttributes['vercel.cache'] != '') AS cacheLookups,
          sum(toFloat64OrZero(logs.LogAttributes['http.response.body.size'])) AS bytes
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['cloud.provider'] = 'vercel'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
          AND logs.LogAttributes['http.request.method'] != ''
          AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 500 AND 599
        GROUP BY key
        ORDER BY requests DESC
        LIMIT 50
        FORMAT JSON

-- builder:vercel-infra:vercelProjectErrorLogsSQL:default
SELECT
          logs.Timestamp AS timestamp,
          leftUTF8(logs.Body, 2000) AS body,
          logs.LogAttributes['vercel.source'] AS source,
          logs.TraceId AS traceId,
          logs.SpanId AS spanId
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['cloud.provider'] = 'vercel'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
          AND logs.SeverityNumber >= 17
        ORDER BY timestamp DESC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-infra:vercelProjectLatencySQL:default
SELECT
          traces.ResourceAttributes['vercel.projectId'] AS projectId,
          any(traces.ServiceName) AS serviceName,
          count() AS spans,
          quantile(0.5)(traces.Duration) / 1000000 AS p50DurationMs,
          quantile(0.95)(traces.Duration) / 1000000 AS p95DurationMs,
          max(traces.Timestamp) AS lastSeen
        FROM traces
        WHERE traces.OrgId = 'org_sql_catalog'
          AND traces.Timestamp >= '2026-01-01 10:30:00'
          AND traces.Timestamp <= '2026-01-03 14:15:00'
          AND mapContains(traces.ResourceAttributes, 'vercel.projectId')
          AND traces.ResourceAttributes['vercel.projectId'] != ''
          AND ((traces.ServiceName = 'vercel.edge-network' AND traces.SpanKind = 'Server') AND traces.SpanAttributes['http.response.status_code'] != '')
        GROUP BY projectId
        LIMIT 1000
        FORMAT JSON

-- builder:vercel-infra:vercelProjectRequestsSQL:default
SELECT
          logs.ResourceAttributes['vercel.project.id'] AS projectId,
          any(logs.ResourceAttributes['vercel.project.name']) AS projectName,
          any(logs.ServiceName) AS serviceName,
          countIf(logs.LogAttributes['http.request.method'] != '') AS requests,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 400 AND 499)) AS requests4xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 500 AND 599)) AS requests5xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND logs.LogAttributes['vercel.cache'] IN ('HIT', 'STALE', 'PRERENDER'))) AS cacheHits,
          countIf((logs.LogAttributes['http.request.method'] != '' AND logs.LogAttributes['vercel.cache'] != '')) AS cacheLookups,
          countIf(logs.SeverityNumber >= 17) AS errorLogs,
          max(logs.Timestamp) AS lastSeen
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['cloud.provider'] = 'vercel'
          AND logs.ResourceAttributes['vercel.project.id'] != ''
        GROUP BY projectId
        ORDER BY requests DESC
        LIMIT 1000
        FORMAT JSON

-- builder:vercel-infra:vercelProjectTopPathsSQL:default
SELECT
          logs.LogAttributes['url.path'] AS path,
          count() AS requests,
          countIf(toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 400 AND 499) AS requests4xx,
          countIf(toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 500 AND 599) AS requests5xx,
          countIf(logs.LogAttributes['vercel.cache'] IN ('HIT', 'STALE', 'PRERENDER')) AS cacheHits,
          countIf(logs.LogAttributes['vercel.cache'] != '') AS cacheLookups
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['cloud.provider'] = 'vercel'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
          AND logs.LogAttributes['http.request.method'] != ''
        GROUP BY path
        ORDER BY requests DESC
        LIMIT 25
        FORMAT JSON

-- builder:vercel-infra:vercelRequestTimeseriesSQL:default
SELECT
          formatDateTime(toStartOfInterval(logs.Timestamp, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          countIf(logs.LogAttributes['http.request.method'] != '') AS requests,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 200 AND 299)) AS requests2xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 300 AND 399)) AS requests3xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 400 AND 499)) AS requests4xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 500 AND 599)) AS requests5xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND logs.LogAttributes['vercel.cache'] IN ('HIT', 'STALE', 'PRERENDER'))) AS cacheHits,
          countIf((logs.LogAttributes['http.request.method'] != '' AND logs.LogAttributes['vercel.cache'] != '')) AS cacheLookups,
          countIf(logs.SeverityNumber >= 17) AS errorLogs
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['cloud.provider'] = 'vercel'
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON

-- builder:vercel-infra:vercelRequestTimeseriesSQL:project
SELECT
          formatDateTime(toStartOfInterval(logs.Timestamp, INTERVAL 300 SECOND), '%Y-%m-%dT%H:%i:%S.%fZ') AS bucket,
          countIf(logs.LogAttributes['http.request.method'] != '') AS requests,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 200 AND 299)) AS requests2xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 300 AND 399)) AS requests3xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 400 AND 499)) AS requests4xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND toUInt16OrZero(logs.LogAttributes['http.response.status_code']) BETWEEN 500 AND 599)) AS requests5xx,
          countIf((logs.LogAttributes['http.request.method'] != '' AND logs.LogAttributes['vercel.cache'] IN ('HIT', 'STALE', 'PRERENDER'))) AS cacheHits,
          countIf((logs.LogAttributes['http.request.method'] != '' AND logs.LogAttributes['vercel.cache'] != '')) AS cacheLookups,
          countIf(logs.SeverityNumber >= 17) AS errorLogs
        FROM logs
        WHERE logs.OrgId = 'org_sql_catalog'
          AND logs.TimestampTime >= '2026-01-01 10:30:00'
          AND logs.TimestampTime <= '2026-01-03 14:15:00'
          AND logs.Timestamp >= '2026-01-01 10:30:00'
          AND logs.Timestamp <= '2026-01-03 14:15:00'
          AND logs.ResourceAttributes['cloud.provider'] = 'vercel'
          AND logs.ResourceAttributes['vercel.project.id'] = 'prj_sql_catalog'
        GROUP BY bucket
        ORDER BY bucket ASC
        LIMIT 2000
        FORMAT JSON