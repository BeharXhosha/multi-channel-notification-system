'use strict';
// Kontrata e observabilitetit (F5): kodi, alarmet dhe dashboard-i duhet të flasin për të njëjtat metrika.
// - çdo metrikë që përdorin observability/rules.yml dhe dashboard-i ekziston në kod (një emër i gabuar = panel bosh,
//   alarm që nuk ndizet kurrë, pa asnjë gabim të dukshëm — prandaj e kap testi)
// - Prometheus mbledh të katër shërbimet; formati i /metrics është i vlefshëm (histogram kumulativ)
// - tracing.js ngarkohet i pari, çdo rresht logu ka trace_id, kopjet e tracing.js/metrics.js janë identike

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8').replace(/\r\n/g, '\n');
const SERVICES = ['intake-api', 'preference-router', 'channel-workers', 'dlq-audit'];

// Emrat e metrikave të deklaruara në kod: counter/gauge/histogram('emri', …) + metrikat e ofruesit të rremë
function declaredMetrics() {
  const names = new Set();
  const sources = SERVICES.flatMap((s) => fs.readdirSync(path.join(root, 'services', s))
    .filter((f) => f.endsWith('.js')).map((f) => read('services', s, f)));
  sources.push(read('tools', 'fake-provider', 'server.js'));
  for (const src of sources) {
    for (const m of src.matchAll(/\b(?:counter|gauge|histogram)\(\s*'([a-z0-9_:]+)'/g)) names.add(m[1]);
    for (const m of src.matchAll(/# TYPE ([a-z0-9_:]+) /g)) names.add(m[1]);
  }
  names.add('up');
  names.add('ALERTS');
  return names;
}

// Emrat e metrikave në një shprehje PromQL (pa funksionet, fjalët kyçe dhe etiketat)
const PROMQL_WORDS = new Set(['sum', 'by', 'rate', 'increase', 'histogram_quantile', 'max', 'min', 'or', 'vector', 'clamp_min',
  'and', 'on', 'without', 'le', 'job', 'avg', 'count', 'abs']);
function metricsIn(expr) {
  const noLabels = expr.replace(/\b(by|without|on|ignoring)\s*\([^)]*\)/g, '')
    .replace(/\{[^}]*\}/g, '').replace(/\[[^\]]*\]/g, '').replace(/"[^"]*"/g, '');
  return [...noLabels.matchAll(/\b([a-zA-Z_:][a-zA-Z0-9_:]*)\b/g)]
    .map((m) => m[1].replace(/_(bucket|sum|count)$/, ''))
    .filter((n) => !PROMQL_WORDS.has(n) && !/^\d/.test(n) && !n.startsWith('job:'));
}

test('observability/rules.yml: çdo alarm përdor metrika që kodi i ekspozon', () => {
  const declared = declaredMetrics();
  const rules = read('observability', 'rules.yml');
  const exprs = [...rules.matchAll(/expr:\s*(\|\n((?:\s{10,}.*\n)+)|(.+))/g)].map((m) => (m[2] || m[3]).trim());
  assert.ok(exprs.length >= 10, `pritej ≥ 10 shprehje, u gjetën ${exprs.length}`);
  for (const e of exprs) for (const n of metricsIn(e)) assert.ok(declared.has(n), `rules.yml përdor "${n}", që nuk ekziston në kod`);
  const alerts = [...rules.matchAll(/^\s*- alert: (\w+)/gm)].map((m) => m[1]);
  for (const a of ['ServiceDown', 'RedisUnreachable', 'OutboxBacklog', 'CircuitBreakerOpen', 'TerminalSLOBreached', 'DuplicateDelivered']) {
    assert.ok(alerts.includes(a), `mungon alarmi ${a}`);
  }
});

test('dashboard RED: çdo panel përdor metrika që ekzistojnë dhe ka Rate, Errors, Duration', () => {
  const declared = declaredMetrics();
  const dash = JSON.parse(read('observability', 'grafana', 'dashboards', 'red.json'));
  const exprs = dash.panels.flatMap((p) => (p.targets || []).map((t) => t.expr));
  for (const e of exprs) for (const n of metricsIn(e)) assert.ok(declared.has(n), `dashboard-i përdor "${n}", që nuk ekziston në kod`);
  const all = exprs.join('\n');
  assert.match(all, /rate\(http_requests_total/);
  assert.match(all, /status=~"5\.\."/);
  assert.match(all, /histogram_quantile\(0\.95, sum by \(job, le\) \(rate\(http_request_duration_seconds_bucket/);
});

test('observability/prometheus.yml mbledh të katër shërbimet në portat e tyre', () => {
  const prom = read('observability', 'prometheus.yml');
  const ports = { 'intake-api': 8081, 'preference-router': 8082, 'channel-workers': 8083, 'dlq-audit': 8084 };
  for (const [svc, port] of Object.entries(ports)) {
    assert.match(prom, new RegExp(`job_name: ${svc}\\n\\s+static_configs: \\[\\{ targets: \\["${svc}:${port}"\\] \\}\\]`));
  }
  assert.match(prom, /rule_files:/);
});

test('metrics.js: formati tekst i Prometheus, histogram kumulativ me +Inf = count', () => {
  delete require.cache[require.resolve(path.join(root, 'services', 'dlq-audit', 'metrics'))];
  const metrics = require(path.join(root, 'services', 'dlq-audit', 'metrics'));
  const h = metrics.histogram('test_duration_seconds', 'test', ['route'], [0.1, 1]);
  h.observe({ route: '/a' }, 0.05);
  h.observe({ route: '/a' }, 0.5);
  h.observe({ route: '/a' }, 5);
  const c = metrics.counter('test_total', 'test', ['status']);
  c.inc({ status: 503 });
  c.inc({ status: 503 });
  const text = metrics.render();
  assert.match(text, /# TYPE test_duration_seconds histogram/);
  assert.match(text, /test_duration_seconds_bucket\{route="\/a",le="0.1"\} 1\n/);
  assert.match(text, /test_duration_seconds_bucket\{route="\/a",le="1"\} 2\n/);
  assert.match(text, /test_duration_seconds_bucket\{route="\/a",le="\+Inf"\} 3\n/);
  assert.match(text, /test_duration_seconds_count\{route="\/a"\} 3\n/);
  assert.match(text, /test_total\{status="503"\} 2\n/);
  assert.equal(metrics.counter('test_total', 'x', ['status']), c, 'regjistrimi i dyfishtë kthen të njëjtën metrikë');
  assert.equal(metrics.routeOf('/v1/dlq/abc:sms/redrive', [[/^\/v1\/dlq\/[^/]+\/redrive$/, '/v1/dlq/:id/redrive']]), '/v1/dlq/:id/redrive');
  assert.equal(metrics.routeOf('/wp-admin', []), 'unmatched', 'URL të panjohura nuk bëhen etiketa');
});

for (const svc of SERVICES) {
  test(`${svc}: tracing.js ngarkohet para http/pg/ioredis dhe çdo rresht logu ka trace_id`, () => {
    const src = read('services', svc, 'server.js');
    const firstRequire = src.match(/require\('([^']+)'\)/)[1];
    assert.equal(firstRequire, './tracing', 'auto-instrumentimi kërkon që tracing.js të ngarkohet i pari');
    assert.match(src, /\.\.\.traceFields\(\), \.\.\.fields/);
    assert.match(src, /metrics\.instrumentHttp\(ROUTES,/);
    assert.match(src, /'x-trace-id'/);
  });

  test(`${svc}: varësitë e OpenTelemetry janë me versione të fiksuara (pa ^ ose ~)`, () => {
    const pkg = JSON.parse(read('services', svc, 'package.json'));
    const otel = Object.entries(pkg.dependencies).filter(([n]) => n.startsWith('@opentelemetry/'));
    assert.ok(otel.length >= 8);
    for (const [n, v] of otel) assert.match(v, /^\d+\.\d+\.\d+$/, `${n}@${v} duhet të jetë versioni i saktë`);
  });
}

test('kopjet e tracing.js dhe metrics.js janë identike në çdo shërbim', () => {
  for (const f of ['tracing.js', 'metrics.js']) {
    const copies = SERVICES.map((s) => read('services', s, f));
    for (const c of copies) assert.equal(c, copies[0], `${f} ndryshon mes shërbimeve`);
  }
});

test('compose: Jaeger, Prometheus dhe Grafana; shërbimet eksportojnë me OTLP', () => {
  const compose = read('compose.yaml');
  assert.match(compose, /image: jaegertracing\/jaeger:\d+\.\d+\.\d+/);
  assert.match(compose, /image: prom\/prometheus:v\d+\.\d+\.\d+/);
  assert.match(compose, /image: grafana\/grafana:\d+\.\d+\.\d+/);
  assert.match(compose, /OTEL_EXPORTER_OTLP_ENDPOINT: http:\/\/jaeger:4318/);
  assert.equal((compose.match(/<<: \*otel-env/g) || []).length, 4, 'të katër shërbimet marrin OTEL_EXPORTER_OTLP_ENDPOINT');
});
