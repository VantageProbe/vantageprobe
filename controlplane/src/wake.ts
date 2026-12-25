import type { Listener } from './listener';

interface Waiter {
  question?: string;
  dropped: boolean;
  wake: () => void;
}

/** A request's place among those that wait for an agent's jobs. */
export interface Waiting {
  /** True once the agent has asked anew: this request's answer would not reach it. */
  readonly dropped: boolean;
  /** Until a job is queued for the agent, or ms have passed. */
  wait(ms: number): Promise<void>;
  cancel(): void;
}

/**
 * Wakes a waiting agent request the moment a job is queued for that agent. Postgres sends the agents' ids with every batch of new jobs (see
 * migration 049), and each server hands them to the requests waiting on it. A request looks once before it waits, and again when
 * notifications may have been missed, so a lost one costs a delay, never a job.
 */
export class JobWake {
  private waiters = new Map<string, Set<Waiter>>();

  constructor(readonly line: Listener) {
    line.on('vantageprobe_jobs', (text) => {
      // '!<agent>!<question>': that agent has asked anew because an answer was lost, and nobody waits for its older questions
      const [, agent, question] = text.split('!');
      if (agent) this.dropOlder(agent, question);
      else for (const id of text.split(',')) if (id) this.wake(id);
    });
    line.onGap(() => this.wakeAll());
  }

  /** True while notifications arrive: a waiting request need not look on its own then. */
  get live(): boolean {
    return this.line.live;
  }

  /** Registers interest in an agent. Call before looking for a job, so a job queued in between is not missed. `question` names the request. */
  subscribe(agentId: string, question?: string): Waiting {
    const set = this.waiters.get(agentId) ?? new Set<Waiter>();
    this.waiters.set(agentId, set);
    let timer: NodeJS.Timeout | undefined;
    let done: () => void = () => undefined;
    const woken = new Promise<void>((resolve) => {
      done = resolve;
    });
    const cancel = () => {
      clearTimeout(timer);
      set.delete(waiter);
      if (!set.size && this.waiters.get(agentId) === set) this.waiters.delete(agentId);
    };
    const waiter: Waiter = {
      question,
      dropped: false,
      wake: () => {
        cancel();
        done();
      },
    };
    set.add(waiter);
    return {
      get dropped() {
        return waiter.dropped;
      },
      wait: (ms) => {
        timer = setTimeout(waiter.wake, Math.max(0, ms));
        return woken;
      },
      cancel,
    };
  }

  private wake(agentId: string): void {
    for (const w of [...(this.waiters.get(agentId) ?? [])]) w.wake();
  }

  private dropOlder(agentId: string, question: string): void {
    for (const w of [...(this.waiters.get(agentId) ?? [])])
      if (w.question !== question) {
        w.dropped = true;
        w.wake();
      }
  }

  /** Has every waiting request look again. */
  wakeAll(): void {
    for (const set of [...this.waiters.values()]) for (const w of [...set]) w.wake();
  }

  /** For tests and metrics: how many requests are waiting. */
  get waiting(): number {
    let n = 0;
    for (const s of this.waiters.values()) n += s.size;
    return n;
  }
}
