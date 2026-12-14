import type { Db } from './db';
import type { RunRow, VisualResultRow } from './dbtypes';
import { recentChangesText } from './changes';
import { explainRun } from './why';
import { failureStory, type FailureStory } from './explain';

/** What a person looking at one run is told besides its numbers: the pictures compared with their baselines, what the run points at, and what changed lately. */
export interface RunExtras {
  visual: VisualResultRow[];
  why: string;
  changes: string;
  /** a failed run in plain words, with how far it reaches and what changed (null for a run that passed) */
  story: FailureStory | null;
}

export async function runExtras(
  db: Db,
  orgId: string,
  run: RunRow,
  type = 'browser',
  files?: { shots: string[]; traces: string[]; videos: string[] },
): Promise<RunExtras> {
  const visual = (
    await db.query<VisualResultRow>(
      'SELECT * FROM visual_results WHERE run_uid = $1 ORDER BY name',
      [run.uid],
    )
  ).rows;
  const why =
    run.check_id && run.agent_uuid
      ? await explainRun(db, run.check_id, run.agent_uuid, run.uid).catch(() => '')
      : '';
  const changes = run.check_id
    ? await recentChangesText(db, orgId, run.check_id, 60).catch(() => '')
    : '';
  const story = await failureStory(db, orgId, run, type, files).catch(() => null);
  return { visual, why, changes, story };
}
