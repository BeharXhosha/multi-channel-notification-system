'use strict';
// Metrika Prometheus pa varësi (F5): Counter, Gauge, Histogram dhe GET /metrics në formatin tekst 0.0.4.
// - http_requests_total{method,route,status} dhe http_request_duration_seconds{method,route}: panelet RED.
// - route është shablloni (p.sh. /v1/dlq/:id/redrive), kurrë URL-ja e plotë: ID-të nuk bëhen etiketa.
// - Asnjë etiketë me email, telefon ose token (AGENTS.md): vetëm kanal, gjendje, arsye, shërbim.
// (Kopje e qëllimshme në çdo shërbim: AGENTS.md ndalon kodin e përbashkët mes shërbimeve.)

const { monitorEventLoopDelay } = require('node:perf_hooks');

const metrics = new Map(); // emri → metrika

function escapeLabel(v) {
  return String(v).replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/"/g, '\\"');
}

function labelText(names, values, extra = '') {
  const parts = names.map((n, i) => `${n}="${escapeLabel(values[i])}"`);
  if (extra) parts.push(extra);
  return parts.length ? `{${parts.join(',')}}` : '';
}

class Metric {
  constructor(type, name, help, labelNames = []) {
    this.type = type;
    this.name = name;
    this.help = help;
    this.labelNames = labelNames;
    this.series = new Map(); // JSON i vlerave të etiketave → vlera
  }

  key(labels = {}) {
    return JSON.stringify(this.labelNames.map((n) => (labels[n] === undefined ? '' : String(labels[n]))));
  }
}

class Counter extends Metric {
  constructor(name, help, labelNames) { super('counter', name, help, labelNames); }
  inc(labels = {}, v = 1) {
    const k = this.key(labels);
    this.series.set(k, (this.series.get(k) || 0) + v);
  }
  render() {
    return [...this.series].map(([k, v]) => `${this.name}${labelText(this.labelNames, JSON.parse(k))} ${v}`);
  }
}

class Gauge extends Metric {
  constructor(name, help, labelNames, collect) {
    super('gauge', name, help, labelNames);
    this.collect = collect; // funksion opsional që vendos vlerat para çdo leximi
  }
  set(labels, v) {
    if (typeof labels === 'number') { v = labels; labels = {}; }
    this.series.set(this.key(labels), v);
  }
  inc(labels = {}, v = 1) { const k = this.key(labels); this.series.set(k, (this.series.get(k) || 0) + v); }
  dec(labels = {}, v = 1) { this.inc(labels, -v); }
  render() {
    if (this.collect) this.collect(this);
    return [...this.series]
      .filter(([, v]) => v !== null && v !== undefined && !Number.isNaN(v))
      .map(([k, v]) => `${this.name}${labelText(this.labelNames, JSON.parse(k))} ${v}`);
  }
}

// Kufijtë në sekonda: nga 5 ms (HTTP i shpejtë) deri në 60 s (SLO-1: gjendja përfundimtare ≤ 60 s)
const DEFAULT_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.2, 0.3, 0.5, 1, 2.5, 5, 10, 20, 30, 45, 60];

class Histogram extends Metric {
  constructor(name, help, labelNames, buckets = DEFAULT_BUCKETS) {
    super('histogram', name, help, labelNames);
    this.buckets = buckets;
  }
  observe(labels, seconds) {
    if (typeof labels === 'number') { seconds = labels; labels = {}; }
    const k = this.key(labels);
    let s = this.series.get(k);
    if (!s) { s = { counts: this.buckets.map(() => 0), sum: 0, count: 0 }; this.series.set(k, s); }
    for (let i = 0; i < this.buckets.length; i++) if (seconds <= this.buckets[i]) s.counts[i]++;
    s.sum += seconds;
    s.count++;
  }
  startTimer(labels = {}) {
    const t0 = process.hrtime.bigint();
    return (more = {}) => this.observe({ ...labels, ...more }, Number(process.hrtime.bigint() - t0) / 1e9);
  }
  render() {
    const out = [];
    for (const [k, s] of this.series) {
      const values = JSON.parse(k);
      this.buckets.forEach((b, i) => out.push(`${this.name}_bucket${labelText(this.labelNames, values, `le="${b}"`)} ${s.counts[i]}`));
      out.push(`${this.name}_bucket${labelText(this.labelNames, values, 'le="+Inf"')} ${s.count}`);
      out.push(`${this.name}_sum${labelText(this.labelNames, values)} ${s.sum}`);
      out.push(`${this.name}_count${labelText(this.labelNames, values)} ${s.count}`);
    }
    return out;
  }
}

// Regjistrimi është idempotent: i njëjti emër kthen të njëjtën metrikë (consumer.js dhe server.js e ndajnë regjistrin)
function register(Cls, name, ...args) {
  if (!metrics.has(name)) metrics.set(name, new Cls(name, ...args));
  return metrics.get(name);
}
const counter = (name, help, labelNames) => register(Counter, name, help, labelNames);
const gauge = (name, help, labelNames, collect) => register(Gauge, name, help, labelNames, collect);
const histogram = (name, help, labelNames, buckets) => register(Histogram, name, help, labelNames, buckets);

// ---------- metrikat e procesit ----------
const loopDelay = monitorEventLoopDelay({ resolution: 20 });
loopDelay.enable();
gauge('process_resident_memory_bytes', 'Memoria RSS e procesit', [], (g) => g.set(process.memoryUsage().rss));
gauge('process_start_time_seconds', 'Koha e nisjes (epoch)', []).set(Math.round(Date.now() / 1000 - process.uptime()));
gauge('nodejs_eventloop_lag_p99_seconds', 'p99 i vonesës së event loop-it', [], (g) => {
  g.set(loopDelay.percentile(99) / 1e9);
  loopDelay.reset();
});
counter('process_cpu_seconds_total', 'CPU (user+system)', []);

function render() {
  const cpu = process.cpuUsage();
  metrics.get('process_cpu_seconds_total').series.set('[]', (cpu.user + cpu.system) / 1e6);
  const lines = [];
  for (const m of metrics.values()) {
    const body = m.render();
    lines.push(`# HELP ${m.name} ${m.help}`, `# TYPE ${m.name} ${m.type}`, ...body);
  }
  return `${lines.join('\n')}\n`;
}

// ---------- HTTP: RED + GET /metrics ----------
const httpRequests = counter('http_requests_total', 'Kërkesat HTTP sipas rrugës dhe statusit', ['method', 'route', 'status']);
const httpDuration = histogram('http_request_duration_seconds', 'Kohëzgjatja e kërkesave HTTP', ['method', 'route']);

// routes: [[RegExp, '/shablloni'], ...]. Çdo rrugë tjetër = "unmatched" (kardinalitet i kufizuar).
function routeOf(pathname, routes) {
  for (const [re, template] of routes) if (re.test(pathname)) return template;
  return 'unmatched';
}

// Mbështjell handler-in e serverit: mat çdo kërkesë dhe u përgjigjet vetë GET /metrics
function instrumentHttp(routes, handler) {
  return (req, res) => {
    const pathname = (req.url || '/').split('?')[0];
    if (req.method === 'GET' && pathname === '/metrics') {
      const body = render();
      res.writeHead(200, { 'content-type': 'text/plain; version=0.0.4; charset=utf-8', 'content-length': Buffer.byteLength(body) });
      return res.end(body);
    }
    const route = routeOf(pathname, routes);
    const t0 = process.hrtime.bigint();
    res.on('finish', () => {
      const s = Number(process.hrtime.bigint() - t0) / 1e9;
      httpRequests.inc({ method: req.method, route, status: res.statusCode });
      httpDuration.observe({ method: req.method, route }, s);
    });
    return handler(req, res);
  };
}

module.exports = { counter, gauge, histogram, render, instrumentHttp, routeOf, DEFAULT_BUCKETS };
