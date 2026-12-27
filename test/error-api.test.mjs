import assert from 'node:assert/strict';
import { test } from 'node:test';
import { GitError, isGitError } from 'git-typescript/errors';
import { isGitError as fromRoot } from 'git-typescript';

test('GitError matches by class and code', () => {
  assert.equal(fromRoot, isGitError);
  const error = new GitError('REF_NOT_FOUND', 'Missing branch');
  assert.equal(isGitError(error, 'other'), false);
  assert.equal(isGitError(error, 'other', 'REF_NOT_FOUND'), true);
  assert.ok(isGitError(error, 'REF_NOT_FOUND'));
  assert.ok(isGitError(error));
  assert.equal(isGitError({ code: 'REF_NOT_FOUND' }), false);
  assert.equal(isGitError(null), false);
});
