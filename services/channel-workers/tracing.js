'use strict';
// Gjurmimi me OpenTelemetry (F5, ADR-011).
// - Ngarkohet PARA http, pg dhe ioredis: auto-instrumentimi i "arnon" këto module kur ngarkohen.
// - Kërkesat HTTP (hyrëse dhe fetch dalës), pyetjet në Postgres dhe komandat Redis bëhen span-e vetë.
// - Mes shërbimeve konteksti kalon me header-in W3C `traceparent`: në HTTP vetë, në Redis Streams si fushë e mesazhit.
// - Span-et eksportohen me OTLP/HTTP vetëm kur OTEL_EXPORTER_OTLP_ENDPOINT është vendosur (compose → Jaeger).
//   Pa të (p.sh. në kind), span-et prapë krijohen: trace_id del në çdo rresht logu dhe kalon mes shërbimeve.
// (Kopje e qëllimshme në çdo shërbim: AGENTS.md ndalon kodin e përbashkët mes shërbimeve.)

const api = require('@opentelemetry/api');
const { TracerProvider, BatchSpanProcessor } = require('@opentelemetry/sdk-trace');
const { AsyncLocalStorageContextManager } = require('@opentelemetry/context-async-hooks');
const { W3CTraceContextPropagator } = require('@opentelemetry/core');
const { resourceFromAttributes } = require('@opentelemetry/resources');
const { registerInstrumentations } = require('@opentelemetry/instrumentation');
const { HttpInstrumentation } = require('@opentelemetry/instrumentation-http');
const { UndiciInstrumentation } = require('@opentelemetry/instrumentation-undici');
const { PgInstrumentation } = require('@opentelemetry/instrumentation-pg');
const { IORedisInstrumentation } = require('@opentelemetry/instrumentation-ioredis');

const SERVICE_NAME = process.env.OTEL_SERVICE_NAME || require('./package.json').name;
const EXPORT = Boolean(process.env.OTEL_EXPORTER_OTLP_ENDPOINT) && process.env.OTEL_TRACES_EXPORTER !== 'none';

const spanProcessors = [];
if (EXPORT) {
  const { OTLPTraceExporter } = require('@opentelemetry/exporter-trace-otlp-http');
  // Eksporti në sfond, në grupe: kërkesa nuk pret kurrë Jaeger-in. Jaeger poshtë = span-e të humbura, jo gabime.
  spanProcessors.push(new BatchSpanProcessor({
    exporter: new OTLPTraceExporter({ timeoutMillis: 2000 }),
    scheduledDelayMillis: 1000, maxQueueSize: 8192, maxExportBatchSize: 512,
  }));
}

const provider = new TracerProvider({
  resource: resourceFromAttributes({
    'service.name': SERVICE_NAME,
    'service.version': process.env.APP_VERSION || 'dev',
  }),
  spanProcessors,
});
api.trace.setGlobalTracerProvider(provider);
api.context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
api.propagation.setGlobalPropagator(new W3CTraceContextPropagator());

const NOISE = /^\/(health|ready|metrics)\b/;
registerInstrumentations({
  instrumentations: [
    // /health, /ready dhe /metrics thirren çdo 2–5 s nga kubelet/Prometheus: pa span-e për to
    new HttpInstrumentation({ ignoreIncomingRequestHook: (req) => NOISE.test(req.url || '') }),
    new UndiciInstrumentation({ ignoreRequestHook: (req) => NOISE.test(req.path || '') }),
    // requireParentSpan: kontrollet periodike (SELECT 1, XREADGROUP BLOCK) nuk krijojnë gjurmë më vete
    new PgInstrumentation({ requireParentSpan: true }),
    new IORedisInstrumentation({ requireParentSpan: true }),
  ],
});

const tracer = api.trace.getTracer(SERVICE_NAME);

// Fushat që i shtohen çdo rreshti logu: trace_id dhe span_id i span-it aktiv (null jashtë çdo kërkese/mesazhi)
function traceFields() {
  const span = api.trace.getActiveSpan();
  const ctx = span && span.spanContext();
  if (!ctx || !api.isSpanContextValid(ctx)) return { trace_id: null };
  return { trace_id: ctx.traceId, span_id: ctx.spanId };
}

// `traceparent` i kontekstit aktiv, për ta ruajtur në outbox ose për ta vënë si fushë në mesazhin e stream-it
function currentTraceparent() {
  const carrier = {};
  api.propagation.inject(api.context.active(), carrier);
  return carrier.traceparent || null;
}

// Ekzekuton fn brenda një span-i të ri, prind i të cilit është `traceparent` (nga mesazhi), ose konteksti aktiv
async function withSpan(name, { traceparent, kind = api.SpanKind.INTERNAL, attributes = {} } = {}, fn) {
  const parent = traceparent
    ? api.propagation.extract(api.ROOT_CONTEXT, { traceparent })
    : api.context.active();
  return tracer.startActiveSpan(name, { kind, attributes }, parent, async (span) => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err);
      span.setStatus({ code: api.SpanStatusCode.ERROR, message: err.message });
      throw err;
    } finally {
      span.end();
    }
  });
}

// Ndalja e butë: span-et e mbetura dërgohen para se procesi të dalë
function shutdownTracing() {
  return provider.shutdown().catch(() => {});
}

module.exports = { api, tracer, traceFields, currentTraceparent, withSpan, shutdownTracing, SpanKind: api.SpanKind };
