import type { Endpoint } from './shared';
import { f } from './shared';

export const TESTS_ENDPOINTS: Endpoint[] = [
  // ---- tests
  {
    method: 'GET',
    path: '/tests/files',
    tag: 'tests',
    summary: 'Files of the deployed tests project',
    example: { files: ['checkout.spec.ts', 'helpers/login.ts'] },
  },
  {
    method: 'PUT',
    path: '/tests/file',
    tag: 'tests',
    summary: 'Write a tests file',
    desc: 'A draft until deployed.',
    body: [
      f('path', 'string', 'Path inside the project, such as `checkout.spec.ts`', true),
      f('content', 'string', 'The file', true),
    ],
    example: { saved: 'checkout.spec.ts', deployed: false },
  },
  {
    method: 'POST',
    path: '/tests/deploy',
    tag: 'tests',
    summary: 'Commit the written files so agents pull them',
    body: [f('message', 'string', 'Commit message')],
    example: { changed: true, commit: 'a1b2c3d', pushed: false },
  },
];
