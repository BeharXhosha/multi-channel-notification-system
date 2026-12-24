'use strict';
// Rezilienca e thirrjeve te ofruesit (F5, ADR-003). Funksione pa I/O, prandaj testohen me orë të rreme.
//
// 1. backoffDelay: exponential backoff me "full jitter" (AWS): vonesa = rastësi(0, min(cap, bazë·2^(n−1))).
//    Pa jitter, të gjitha dërgimet që dështuan në të njëjtën sekondë riprovojnë në të njëjtën sekondë
//    dhe e godasin ofruesin që sapo u ngrit me një valë ("thundering herd").
// 2. CircuitBreaker: një për ofrues (email, sms, push), jo global.
//    CLOSED → OPEN pas 5 dështimesh radhazi ose ≥ 50 % dështime në 10 s (min. 20 thirrje).
//    OPEN: asnjë thirrje (fail-fast, pa pritur timeout-in). Pas 15 s → HALF_OPEN.
//    HALF_OPEN: lejon 3 thirrje sondë; 3 suksese → CLOSED, një dështim → OPEN sërish.
// 3. TokenBucket: kufiri i shpejtësisë për ofrues (kuota). Teprica pret, nuk hidhet.

function backoffDelay(attempt, { baseMs = 1000, capMs = 16000, minMs = 100, random = Math.random } = {}) {
  const ceiling = Math.min(capMs, baseMs * 2 ** Math.max(0, attempt - 1));
  return Math.max(minMs, Math.round(random() * ceiling));
}

const STATE_VALUE = { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 };

class CircuitBreaker {
  constructor({
    name,
    consecutiveFailures = 5,
    failureRate = 0.5,
    minCalls = 20,
    windowMs = 10000,
    openMs = 15000,
    halfOpenProbes = 3,
    now = Date.now,
    onStateChange = () => {},
  } = {}) {
    Object.assign(this, { name, consecutiveFailures, failureRate, minCalls, windowMs, openMs, halfOpenProbes, now, onStateChange });
    this.state = 'CLOSED';
    this.window = [];        // [{ t, ok }] e 10 sekondave të fundit
    this.streak = 0;         // dështime radhazi
    this.openedAt = null;
    this.probesInFlight = 0;
    this.probeSuccesses = 0;
    this.failureCount = 0;   // gjithsej, për /v1/providers/status
    this.lastFailureAt = null;
  }

  transition(to, reason) {
    if (this.state === to) return;
    const from = this.state;
    this.state = to;
    if (to === 'OPEN') this.openedAt = this.now();
    if (to === 'HALF_OPEN') { this.probesInFlight = 0; this.probeSuccesses = 0; }
    if (to === 'CLOSED') { this.window = []; this.streak = 0; this.openedAt = null; }
    this.onStateChange({ name: this.name, from, to, reason });
  }

  // A lejohet një thirrje tani? Në HALF_OPEN, true do të thotë "kjo është një nga sondat".
  allow() {
    if (this.state === 'OPEN' && this.now() - this.openedAt >= this.openMs) this.transition('HALF_OPEN', 'open_timeout');
    if (this.state === 'CLOSED') return true;
    if (this.state === 'HALF_OPEN' && this.probesInFlight + this.probeSuccesses < this.halfOpenProbes) {
      this.probesInFlight++;
      return true;
    }
    return false;
  }

  // Kur mund të provohet sërish (ms epoch): në OPEN = fundi i 15 sekondave; përndryshe tani
  retryAt() {
    return this.state === 'OPEN' ? this.openedAt + this.openMs : this.now();
  }

  // ok: true = ofruesi u përgjigj shëndetshëm, false = dështim (timeout, rrjet, 5xx, 429),
  // null = thirrja nuk u bë (p.sh. afati); vetëm liron vendin e sondës në HALF_OPEN
  record(ok) {
    const t = this.now();
    if (ok === null) {
      if (this.state === 'HALF_OPEN') this.probesInFlight = Math.max(0, this.probesInFlight - 1);
      return undefined;
    }
    if (this.state === 'HALF_OPEN') {
      this.probesInFlight = Math.max(0, this.probesInFlight - 1);
      if (!ok) { this.noteFailure(t); return this.transition('OPEN', 'probe_failed'); }
      this.probeSuccesses++;
      if (this.probeSuccesses >= this.halfOpenProbes) this.transition('CLOSED', 'probes_succeeded');
      return undefined;
    }
    if (this.state === 'OPEN') return undefined; // përgjigje e vonuar nga para hapjes: nuk ndryshon asgjë

    this.window.push({ t, ok });
    while (this.window.length && this.window[0].t < t - this.windowMs) this.window.shift();
    if (ok) { this.streak = 0; return undefined; }

    this.noteFailure(t);
    this.streak++;
    const failed = this.window.filter((c) => !c.ok).length;
    if (this.streak >= this.consecutiveFailures) return this.transition('OPEN', `${this.streak}_consecutive_failures`);
    if (this.window.length >= this.minCalls && failed / this.window.length >= this.failureRate) {
      return this.transition('OPEN', `failure_rate_${Math.round((100 * failed) / this.window.length)}pct`);
    }
    return undefined;
  }

  noteFailure(t) {
    this.failureCount++;
    this.lastFailureAt = t;
  }

  status() {
    return {
      state: this.state,
      failure_count: this.failureCount,
      ...(this.lastFailureAt ? { last_failure_at: new Date(this.lastFailureAt).toISOString() } : {}),
      ...(this.state === 'OPEN' ? { opens_at: new Date(this.retryAt()).toISOString() } : {}),
    };
  }
}

// Token bucket: `ratePerS` shenja në sekondë, deri në `burst`. take() kthen sa ms duhet pritur (0 = menjëherë).
class TokenBucket {
  constructor({ ratePerS = 200, burst = ratePerS, now = Date.now } = {}) {
    Object.assign(this, { ratePerS, burst, now });
    this.tokens = burst;
    this.updatedAt = now();
  }

  take() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + ((t - this.updatedAt) / 1000) * this.ratePerS);
    this.updatedAt = t;
    this.tokens -= 1; // rezervon shenjën edhe kur duhet pritur: thirrësit e radhës presin pas tij
    return this.tokens >= 0 ? 0 : Math.ceil((-this.tokens / this.ratePerS) * 1000);
  }

  refund() { this.tokens = Math.min(this.burst, this.tokens + 1); } // shenja e rezervuar nuk u përdor
}

module.exports = { backoffDelay, CircuitBreaker, TokenBucket, STATE_VALUE };
