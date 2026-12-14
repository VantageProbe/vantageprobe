import { fmtLatency, type Json } from './views';

export interface Cause {
  /** Higher means more likely. Only ever built from numbers the run itself recorded. */
  weight: number;
  text: string;
  evidence: string[];
}

export interface Diagnosis {
  causes: Cause[];
  /** One sentence naming the likeliest cause, with what it rests on. */
  sentence: string;
}

/**
 * Judgements, not measurements: the points at which a number is worth mentioning. They are named here so they can be read and argued with,
 * and they only decide whether a factor is listed, never whether a run passed. A factor with no direct evidence is never listed.
 */
export const LIMITS = {
  /** Fewer segments than this say nothing about loss: a single resend in a short exchange is 10%. */
  minSegments: 30,
  /** Share of segments sent again (or arriving out of order) at which loss is worth listing. */
  lossPct: 2,
  /** A round trip this long is a long path (about intercontinental), worth listing when the run was slow. */
  longRttMs: 200,
  /** Agent busy: see the agent's own verdict (probe.busy), which has its own limits. */
} as const;

const phaseCause: Record<string, string> = {
  dns: 'name resolution from the agent',
  connect: 'the network path to the server (nothing connected)',
  tunnel: 'the proxy reaching the server',
  tls: 'the secure handshake',
  send: 'the connection being cut as the request was sent',
  wait: 'the application behind the server (it accepted the request and sent nothing back)',
  download: 'the connection breaking while the answer was coming down',
  reply: 'the server or the path to it (the question was sent and no answer came back)',
  login: 'the database refusing the sign-in (the user, password, login method or database name)',
  query: 'the database itself (it accepted the sign-in and the query then failed)',
};

/** Whether the machine that ran the check was itself too busy for the number to be trusted. */
function busyAgent(probe: Json | undefined): Cause | null {
  if (probe?.busy !== true) return null;
  return {
    weight: 70,
    text: 'the agent was overloaded, so this run measured the agent as much as the target',
    evidence: [String(probe.reason ?? 'high load')],
  };
}

function tcpCauses(tcp: Json | undefined): Cause[] {
  if (!tcp) return [];
  const out: Cause[] = [];
  // The counters cover the whole life of the connection: on a reused one they describe earlier requests too, so they say nothing about this run.
  if (tcp.connection_reused === true) return [];
  const sent = Number(tcp.segments_out);
  const got = Number(tcp.segments_in);
  const resent = Number(tcp.retransmits);
  const pct = Number(tcp.retransmit_pct);
  const ooo = Number(tcp.out_of_order);
  const what = tcp.to_proxy ? 'to the proxy' : 'to the server';
  if (sent >= LIMITS.minSegments && resent > 0 && pct >= LIMITS.lossPct) {
    out.push({
      weight: 70,
      text: `packet loss on the way ${what}`,
      evidence: [`${resent} of ${sent} segments (${pct}%) had to be sent again`],
    });
  }
  if (got >= LIMITS.minSegments && ooo >= 3 && (100 * ooo) / got >= LIMITS.lossPct) {
    out.push({
      weight: 55,
      text: `loss or reordering on the way back ${what}`,
      evidence: [`${ooo} of ${got} segments arrived out of order`],
    });
  }
  const rtt = Number(tcp.rtt_ms);
  if (rtt >= LIMITS.longRttMs) {
    out.push({
      weight: 45,
      text: `a long network path (the connection's round trip is ${fmtLatency(rtt)})`,
      evidence: [`round trip ${fmtLatency(rtt)}`],
    });
  }
  return out;
}

/**
 * Ranks what most likely explains a failed or slow run from what the run recorded about itself:
 * where it stopped, the status, the agent's own load, and the kernel's counters for the connection.
 * Returns null for a healthy run with nothing worth saying. It points at where to look first and gives the numbers behind it; it never says what the cause is.
 */
export function diagnose(
  data: Json | null | undefined,
  status: string,
  steps?: Record<string, number> | null,
): Diagnosis | null {
  if (!data) return null;
  const causes: Cause[] = [];
  const failed = status !== 'passed';
  const tcp = data.tcp as Json | undefined;
  const probe = data.probe as Json | undefined;
  const clean =
    !!tcp &&
    tcp.connection_reused !== true &&
    Number(tcp.retransmits) === 0 &&
    Number(tcp.out_of_order) === 0 &&
    Number(tcp.segments_out) >= LIMITS.minSegments / 3;

  const slowStep = (() => {
    if (!steps) return null;
    const total = Object.values(steps).reduce((a, b) => a + (Number(b) || 0), 0);
    const [name, ms] = Object.entries(steps).sort((a, b) => Number(b[1]) - Number(a[1]))[0] ?? [];
    return total >= 500 && ms !== undefined && Number(ms) / total >= 0.7
      ? { name, ms: Number(ms), share: Math.round((Number(ms) / total) * 100) }
      : null;
  })();

  if (failed) {
    const phase = typeof data.failed_phase === 'string' ? data.failed_phase : '';
    const code = Number(data.status_code);
    if (phase && phaseCause[phase]) {
      const ev = [`it stopped at the ${phase} stage`];
      if (phase === 'wait' && clean)
        ev.push('the connection itself looked clean, with no resent or out-of-order segments');
      causes.push({
        weight: phase === 'wait' && clean ? 85 : 65,
        text: phaseCause[phase],
        evidence: ev,
      });
    } else if (code >= 500) {
      causes.push({
        weight: 75,
        text: 'the server or a gateway in front of it (it answered with an error of its own)',
        evidence: [`status ${code}`],
      });
    } else if (code >= 400) {
      causes.push({
        weight: 75,
        text: 'the request itself (the server is reachable and refused it)',
        evidence: [`status ${code}`],
      });
    }
  } else if (slowStep) {
    causes.push({
      weight: 40,
      text: `time spent in ${slowStep.name}`,
      evidence: [`${fmtLatency(slowStep.ms)}, ${slowStep.share}% of the run`],
    });
  }

  const tc = tcpCauses(tcp);
  // Network loss only matters when something went wrong or was slow.
  if (failed || slowStep) causes.push(...tc);
  const busy = busyAgent(probe);
  if (busy && (failed || slowStep)) causes.push(busy);

  if (!causes.length) return null;
  causes.sort((a, b) => b.weight - a.weight);
  const top = causes[0];
  const rest = causes.slice(1, 3).map((c) => c.text);
  let sentence = `Look first at ${top.text} (${top.evidence.join('; ')}).`;
  if (rest.length) sentence += ` Also worth a look: ${rest.join('; ')}.`;
  return { causes, sentence };
}
