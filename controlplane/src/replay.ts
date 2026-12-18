/**
 * A replay harness for detectors: run a detector over a series of runs as if it were live, and score what it would have said against the
 * stretches that were really bad. It exists so a new way of deciding "this is unusual" (a changepoint test, a verdict rule) is judged on
 * history, with numbers, before it can wake anyone: how many real incidents it caught, how long after they began, and how many alerts it
 * raised that nobody needed.
 */
export interface Point {
  t: number; // seconds
  ms: number | null; // null for a failed run
  ok: boolean;
}

/** A detector sees one run at a time, oldest first, and says whether to be alerting after it. It may keep state. */
export interface Detector {
  observe(p: Point): boolean;
}

export interface Incident {
  from: number; // seconds
  to: number;
}

export interface Score {
  incidents: number;
  caught: number; // incidents during which the detector alerted at least once
  recall: number; // caught / incidents
  /** Median seconds from the start of a caught incident to the first alert; null when none was caught. */
  delayMedianSec: number | null;
  /** Alerts raised (a new alert starts when the detector goes from quiet to alerting). */
  alerts: number;
  /** Alerts that began outside every incident (allowing `graceSec` after it ends). */
  falseAlerts: number;
  precision: number; // 1 - falseAlerts / alerts (1 when there were no alerts)
  falseAlertsPerDay: number;
}

export function replay(
  series: Point[],
  detector: Detector,
  incidents: Incident[],
  graceSec = 600,
): Score {
  const starts: number[] = [];
  let was = false;
  for (const p of series) {
    const now = detector.observe(p);
    if (now && !was) starts.push(p.t);
    was = now;
  }
  const inside = (t: number) => incidents.some((i) => t >= i.from && t <= i.to + graceSec);
  const delays: number[] = [];
  let caught = 0;
  for (const i of incidents) {
    const first = starts.find((t) => t >= i.from && t <= i.to + graceSec);
    if (first !== undefined) {
      caught++;
      delays.push(Math.max(0, first - i.from));
    }
  }
  delays.sort((a, b) => a - b);
  const falseAlerts = starts.filter((t) => !inside(t)).length;
  const days = series.length > 1 ? (series[series.length - 1].t - series[0].t) / 86400 : 0;
  return {
    incidents: incidents.length,
    caught,
    recall: incidents.length ? caught / incidents.length : 1,
    delayMedianSec: delays.length ? delays[Math.floor(delays.length / 2)] : null,
    alerts: starts.length,
    falseAlerts,
    precision: starts.length ? 1 - falseAlerts / starts.length : 1,
    falseAlertsPerDay: days > 0 ? falseAlerts / days : 0,
  };
}

// ---- detectors ----------------------------------------------------------------------------------------------------------------------

/** Over a fixed number of milliseconds for `consecutive` runs in a row (the `duration_over_ms` rule). */
export function fixedThreshold(limitMs: number, consecutive: number): Detector {
  let run = 0;
  return {
    observe(p) {
      run = p.ok && p.ms !== null && p.ms > limitMs ? run + 1 : 0;
      return run >= consecutive;
    },
  };
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

/**
 * What the product does now (`duration_anomaly`): the median of the passed runs in a trailing window plus k robust deviations, also at
 * least 30% and 50 ms above it, for `consecutive` runs in a row.
 */
export function madBaseline(opts: { k?: number; consecutive: number; window?: number }): Detector {
  const k = opts.k ?? 4;
  const window = opts.window ?? 2000;
  const hist: number[] = [];
  let run = 0;
  return {
    observe(p) {
      let unusual = false;
      if (p.ok && p.ms !== null && hist.length >= 30) {
        const med = median(hist);
        const mad = median(hist.map((x) => Math.abs(x - med)));
        const lim = Math.max(med + k * 1.4826 * mad, med * 1.3, med + 50);
        unusual = p.ms > lim;
      }
      // the baseline learns only from runs that were not unusual, or a long slowdown would become "normal" and end its own alert
      if (p.ok && p.ms !== null && !unusual) {
        hist.push(p.ms);
        if (hist.length > window) hist.shift();
      }
      run = unusual ? run + 1 : 0;
      return run >= opts.consecutive;
    },
  };
}

/**
 * A one-sided CUSUM on log latency against a frozen robust reference (median and MAD of the last `window` quiet runs). Small, sustained
 * shifts add up where a single threshold on one run never fires: `slack` is the shift (in robust deviations) to ignore, `limit` how much
 * accumulated evidence raises the alarm. The accumulator resets when evidence is back to zero, and the reference only learns from quiet runs.
 */
export function cusum(
  opts: { slack?: number; limit?: number; window?: number; minSamples?: number } = {},
): Detector {
  const slack = opts.slack ?? 0.75;
  const limit = opts.limit ?? 12;
  const window = opts.window ?? 300; // per hour of the day
  const minSamples = opts.minSamples ?? 20;
  // Latency has a daily rhythm, so each hour of the day keeps its own reference; until an hour has enough runs the whole day is used.
  const byHour: number[][] = Array.from({ length: 24 }, () => []);
  const all: number[] = [];
  let s = 0;
  let on = false;
  const learn = (h: number, x: number) => {
    byHour[h].push(x);
    if (byHour[h].length > window) byHour[h].shift();
    all.push(x);
    if (all.length > window * 4) all.shift();
  };
  return {
    observe(p) {
      if (!p.ok || p.ms === null || p.ms <= 0) return on; // a failed run says nothing about latency
      const x = Math.log(p.ms);
      const h = Math.floor((p.t % 86400) / 3600);
      const ref = byHour[h].length >= minSamples ? byHour[h] : all;
      if (ref.length >= minSamples * 2) {
        const med = median(ref);
        const mad = Math.max(median(ref.map((v) => Math.abs(v - med))) * 1.4826, 0.02); // a floor: a very steady check is not infinitely sensitive
        const z = (x - med) / mad;
        s = Math.max(0, s + Math.min(z, 3) - slack); // one wild run adds at most 2: spikes cannot alert on their own
        // the reference learns from every run that is not extreme, not only while quiet, or a normal rise in the morning would never be learned
        if (z < 3) learn(h, x);
      } else learn(h, x);
      // once raised, the alert holds until the evidence has drained to nothing, so a score hovering at the limit is one alert, not twenty
      if (s > limit) on = true;
      else if (s === 0) on = false;
      return on;
    },
  };
}

// ---- synthetic history -----------------------------------------------------------------------------------------------------------------

/** A small seeded generator, so a scenario is the same every time. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface Scenario {
  /** Run interval in seconds. */
  every: number;
  days: number;
  baseMs: number;
  /** Spread of the log latency (0.1 is a steady service, 0.4 a noisy one). */
  noise: number;
  /** A daily swing, as a fraction of the base (0.2 = 20% slower at the daily peak). */
  daily: number;
  /** Slowdowns to inject: from/to in seconds, `factor` times the usual. */
  slowdowns: { from: number; to: number; factor: number }[];
  /** Outages: runs fail. */
  outages: { from: number; to: number }[];
  /** Chance that a run is a one-off slow spike of 5x. */
  spikeRate: number;
  seed: number;
}

export function synth(s: Scenario): { series: Point[]; incidents: Incident[] } {
  const r = rng(s.seed);
  const gauss = () => Math.sqrt(-2 * Math.log(r() || 1e-9)) * Math.cos(2 * Math.PI * r());
  const series: Point[] = [];
  for (let t = 0; t < s.days * 86400; t += s.every) {
    if (s.outages.some((o) => t >= o.from && t <= o.to)) {
      series.push({ t, ms: null, ok: false });
      continue;
    }
    let ms =
      s.baseMs *
      (1 + s.daily * Math.sin((2 * Math.PI * (t % 86400)) / 86400)) *
      Math.exp(s.noise * gauss());
    for (const d of s.slowdowns) if (t >= d.from && t <= d.to) ms *= d.factor;
    if (r() < s.spikeRate) ms *= 5;
    series.push({ t, ms: Math.round(ms), ok: true });
  }
  const incidents = [...s.slowdowns.map((d) => ({ from: d.from, to: d.to })), ...s.outages];
  return { series, incidents };
}
