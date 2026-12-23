import { expect, it } from 'vitest'
import { shouldSoftHideTaskPageGitHubWorkItem } from './task-page-github-work-item-filter-membership'
import { parseTaskQuery } from '../../../../../../shared/work-items/task-query'

const hide = (query: string, assignees: { login: string }[] | undefined) =>
  shouldSoftHideTaskPageGitHubWorkItem({
    // oxlint-disable-next-line typescript/consistent-type-assertions -- SAFETY: membership reads only login.
    item: { state: 'open', assignees: assignees as never, reviewRequests: [] },
    query: parseTaskQuery(query),
    viewerLogin: 'alice',
    skipMeQualifiers: false
  })

it.each([
  // Why: list rows carry no assignees, so a reviewer edit must not read as "unassigned".
  ['is:open assignee:alice', undefined, false],
  ['is:open assignee:@me', undefined, false],
  ['is:open assignee:alice', [{ login: 'Alice' }], false],
  ['is:open assignee:alice', [{ login: 'bob' }], true],
  ['is:open assignee:alice', [], true]
])('%s with assignees %j hides: %s', (query, assignees, expected) => {
  expect(hide(query, assignees)).toBe(expected)
})
