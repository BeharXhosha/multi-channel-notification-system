'use strict';
// Kontrata mes kodit, OpenAPI-t dhe manifesteve Kubernetes (F3, ADR-008):
// - çdo shërbim deklaron GET /ready në OpenAPI dhe e implementon
// - readinessProbe → /ready, livenessProbe → /health (liveness nuk varet nga DB)
// - maxUnavailable 0 + preStop në çdo Deployment të shërbimeve
// - çdo lidhje e Postgres ka dëgjues 'error' (përndryshe rënia e DB rrëzon procesin dhe pod-i riniset)
// - kopjet e lifecycle.js dhe consumer.js janë identike (AGENTS.md: kopje të qëllimshme, jo kod i përbashkët)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..', '..');
const read = (...p) => fs.readFileSync(path.join(root, ...p), 'utf8').replace(/\r\n/g, '\n');
const SERVICES = ['intake-api', 'preference-router', 'channel-workers', 'dlq-audit'];

// Pa parser YAML (ADR-007): blloku i një probe deri te çelësi i radhës në të njëjtin nivel
function probePath(yaml, probe) {
  const m = yaml.match(new RegExp(`\\n(\\s+)${probe}:\\n([\\s\\S]*?)(?=\\n\\1\\S)`));
  if (!m) return null;
  const p = m[2].match(/path:\s*(\S+)/);
  return p ? p[1] : null;
}

for (const svc of SERVICES) {
  test(`${svc}: OpenAPI deklaron GET /ready me 200 dhe 503`, () => {
    const api = read('contracts', `${svc}.openapi.yaml`);
    const block = api.split('\n  /ready:\n')[1];
    assert.ok(block, '/ready mungon te paths');
    const get = block.split(/\n {2}\/|\ncomponents:/)[0];
    assert.match(get, /'200':/);
    assert.match(get, /'503':/);
  });

  test(`${svc}: kodi implementon /ready dhe /health`, () => {
    const src = read('services', svc, 'server.js');
    assert.match(src, /url\.pathname === '\/ready'/);
    assert.match(src, /url\.pathname === '\/health'/);
  });

  test(`${svc}: lidhjet e Postgres kanë dëgjues 'error' (rënia e DB nuk e rrëzon procesin)`, () => {
    const src = read('services', svc, 'server.js');
    assert.match(src, /pool\.on\('error'/);
    assert.match(src, /pool\.on\('connect', \(client\) => client\.on\('error'/);
  });

  test(`${svc}: Deployment përdor /ready për readiness dhe /health për liveness`, () => {
    const yaml = read('k8s', `${svc}.yaml`);
    assert.equal(probePath(yaml, 'readinessProbe'), '/ready');
    assert.equal(probePath(yaml, 'livenessProbe'), '/health');
    assert.match(yaml, /maxUnavailable:\s*0\b/, 'rolling update pa ndërprerje kërkon maxUnavailable: 0');
    assert.match(yaml, /preStop:/, 'preStop mungon');
    assert.match(yaml, /runAsNonRoot:\s*true/);
  });
}

test('kopjet e lifecycle.js dhe consumer.js janë identike', () => {
  const lifecycle = SERVICES.map((s) => read('services', s, 'lifecycle.js'));
  for (const c of lifecycle) assert.equal(c, lifecycle[0], 'lifecycle.js ndryshon mes shërbimeve');
  const consumers = SERVICES.filter((s) => fs.existsSync(path.join(root, 'services', s, 'consumer.js')))
    .map((s) => read('services', s, 'consumer.js'));
  assert.equal(consumers.length, 3);
  for (const c of consumers) assert.equal(c, consumers[0], 'consumer.js ndryshon mes shërbimeve');
});
