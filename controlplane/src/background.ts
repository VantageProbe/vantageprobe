/**
 * Work that goes on after the request or timer that started it has been answered: telling people about an alert, running a workflow. It is
 * kept track of here so a stopping server can wait for it, and a test can look at the outcome.
 */
const going = new Set<Promise<void>>();

/** Lets `work` go on by itself. A failure is logged as `what`; whoever started it is not told. */
export function inBackground(what: string, work: Promise<unknown>): void {
  const p: Promise<void> = work
    .then(
      () => undefined,
      (e) => console.error(`${what}:`, (e as Error).message),
    )
    .finally(() => going.delete(p));
  going.add(p);
}

/** Resolves once nothing is going on in the background any more, the work that this work started included. */
export async function settled(): Promise<void> {
  while (going.size) await Promise.all(going);
}
