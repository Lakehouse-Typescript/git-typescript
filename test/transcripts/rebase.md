# Moving commits

    $ git init -q -b main
    $ seq 5 > n && git add . && git commit -qm base
    $ git checkout -q -b topic && echo a > a && git add . && git commit -qm "add a" && echo b > b && git add . && git commit -qm "add b" && seq 6 > n && git commit -qam "six"
    $ git checkout -q main && echo m > m && git add . && git commit -qm "main goes on"

## Rebase

    $ git rebase main topic; git log --oneline --graph --all
    * 084e98b six
    * e11e54c add b
    * 665c778 add a
    * d2e9694 main goes on
    * e789b86 base
    Rebasing (1/3)\rRebasing (2/3)\rRebasing (3/3)\rSuccessfully rebased and updated refs/heads/topic.
    $ git rebase main; git rebase --force-rebase HEAD~1
    Current branch topic is up to date.
    Current branch topic is up to date, rebase forced.
    Rebasing (1/1)\rSuccessfully rebased and updated refs/heads/topic.
    $ git checkout -q -b onto topic && git rebase --onto main~1 HEAD~2; git log --oneline
    f333fe6 six
    4b67d75 add b
    e789b86 base
    Rebasing (1/2)\rRebasing (2/2)\rSuccessfully rebased and updated refs/heads/onto.
    $ git rebase nowhere; git rebase --continue
    fatal: invalid upstream 'nowhere'
    fatal: no rebase in progress
    [128]
    $ git checkout -q -b clash main~1 && seq 5 7 > n && git commit -qam "clash" && echo later > later && git add . && git commit -qm later
    $ git rebase topic
    Auto-merging n
    CONFLICT (content): Merge conflict in n
    Rebasing (1/2)\rerror: could not apply 0481070... clash
    hint: Resolve all conflicts manually, mark them as resolved with
    hint: "git add/rm <conflicted_files>", then run "git rebase --continue".
    hint: You can instead skip this commit: run "git rebase --skip".
    hint: To abort and get back to the state before "git rebase", run "git rebase --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    Could not apply 0481070... # clash
    [1]
    $ git status; git diff; git rebase --show-current-patch; git rebase topic
    interactive rebase in progress; onto 89aa7eb
    Last command done (1 command done):
       pick 0481070 # clash
    Next command to do (1 remaining command):
       pick 728fad7 # later
      (use "git rebase --edit-todo" to view and edit)
    You are currently rebasing branch 'clash' on '89aa7eb'.
      (fix conflicts and then run "git rebase --continue")
      (use "git rebase --skip" to skip this patch)
      (use "git rebase --abort" to check out the original branch)

    Unmerged paths:
      (use "git restore --staged <file>..." to unstage)
      (use "git add <file>..." to mark resolution)
    	both modified:   n

    no changes added to commit (use "git add" and/or "git commit -a")
    diff --cc n
    index b414108,e64e44e..0000000
    --- a/n
    +++ b/n
    @@@ -1,6 -1,3 +1,6 @@@
    - 1
    - 2
    - 3
    - 4
      5
      6
    ++<<<<<<< HEAD
    ++=======
    + 7
    ++>>>>>>> 0481070 (clash)
    commit 04810706c593e97c97e463c5af1f211670a0490b
    Author: Ada <ada@example.com>
    Date:   Tue Nov 14 23:36:20 2023 +0100

        clash

    diff --git a/n b/n
    index 8a1218a..e64e44e 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,3 @@
    -1
    -2
    -3
    -4
     5
    +6
    +7
    fatal: It seems that there is already a rebase-merge directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-merge"
    and run me again.  I am stopping in case you still have something
    valuable there.
    [128]
    $ git rebase --skip; git log --oneline -3; git reset -q --hard ORIG_HEAD && git log --oneline -2
    7595755 later
    89aa7eb six
    e11e54c add b
    728fad7 later
    0481070 clash
    Rebasing (2/2)\rSuccessfully rebased and updated refs/heads/clash.
    $ git rebase topic -q
    Auto-merging n
    CONFLICT (content): Merge conflict in n
    error: could not apply 0481070... clash
    hint: Resolve all conflicts manually, mark them as resolved with
    hint: "git add/rm <conflicted_files>", then run "git rebase --continue".
    hint: You can instead skip this commit: run "git rebase --skip".
    hint: To abort and get back to the state before "git rebase", run "git rebase --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    Could not apply 0481070... # clash
    [1]
    $ printf 'both\n' > n && git rebase --continue; git add n; GIT_EDITOR=: git rebase --continue; git log --oneline -3
    n: needs merge
    You must edit all merge conflicts and then
    mark them as resolved using git add
    [detached HEAD 79e02e3] clash
     Author: Ada <ada@example.com>
     1 file changed, 1 insertion(+), 6 deletions(-)
    af6f631 later
    79e02e3 clash
    89aa7eb six
    $ git reset -q --hard main && git rebase --quit
    fatal: no rebase in progress
    [128]
    $ git checkout -q -b fix main && echo 1 > f && git add . && git commit -qm "new f" && echo x > x && git add . && git commit -qm "x" && echo 2 >> f && git commit -qa --fixup=HEAD~1 && echo 3 >> x && git commit -qa --squash=HEAD~1 -m "and more" && git log --oneline -5
    1e43196 squash! x
    3eb95d7 fixup! new f
    5643afd x
    5b895fd new f
    d2e9694 main goes on
    $ GIT_SEQUENCE_EDITOR=: GIT_EDITOR=: git rebase -i --autosquash main; git log --format='%s%n%b' --stat main..
    [detached HEAD 8e14d9f] x
     Author: Ada <ada@example.com>
     Date: Tue Nov 14 23:59:20 2023 +0100
     1 file changed, 2 insertions(+)
     create mode 100644 x
    x
    and more


     x | 2 ++
     1 file changed, 2 insertions(+)
    new f


     f | 2 ++
     1 file changed, 2 insertions(+)
    Rebasing (2/4)\rRebasing (3/4)\rRebasing (4/4)\rSuccessfully rebased and updated refs/heads/fix.
    $ echo dirty >> f && git rebase topic; git rebase --autostash topic; git status -s; git log --oneline -3; git reset -q --hard
    Created autostash: 2c9a86c
     M f
    a9cfef1 x
    141fe57 new f
    89aa7eb six
    error: cannot rebase: You have unstaged changes.
    error: Please commit or stash them.
    Rebasing (1/2)\rRebasing (2/2)\rApplied autostash.
    Successfully rebased and updated refs/heads/fix.
    $ git rebase --apply main; git log --oneline -3; git rebase --signoff --keep-base main; git log -1 --format=%B
    Current branch fix is up to date.
    a9cfef1 x
    141fe57 new f
    89aa7eb six
    Current branch fix is up to date, rebase forced.
    x

    and more

    Signed-off-by: Grace <grace@example.com>

    Rebasing (1/5)\rRebasing (2/5)\rRebasing (3/5)\rRebasing (4/5)\rRebasing (5/5)\rSuccessfully rebased and updated refs/heads/fix.
    $ git checkout -q -b merges main && git merge -q --no-ff topic -m "take topic" && git rebase --rebase-merges --force-rebase main~1; git log --oneline --graph -7
    *   34235b0 take topic
    |\  
    | * 9c3ea93 six
    | * 10f6f1f add b
    | * 3a42015 add a
    |/  
    * a655a9e main goes on
    * e789b86 base
    Rebasing (1/10)\rRebasing (2/10)\rRebasing (3/10)\rRebasing (4/10)\rRebasing (5/10)\rRebasing (6/10)\rRebasing (7/10)\rRebasing (8/10)\rRebasing (9/10)\rRebasing (10/10)\rSuccessfully rebased and updated refs/heads/merges.
    $ git rebase --abort
    fatal: no rebase in progress
    [128]

## Cherry-pick

    $ git checkout -q -b pick main~1 && git cherry-pick topic~1; git cherry-pick -x topic~2; git log -1 --format=%B; git cherry-pick topic~2..topic
    [pick e31f609] add b
     Author: Ada <ada@example.com>
     Date: Tue Nov 14 23:21:20 2023 +0100
     1 file changed, 1 insertion(+)
     create mode 100644 b
    [pick eb636a1] add a
     Author: Ada <ada@example.com>
     Date: Tue Nov 14 23:19:20 2023 +0100
     1 file changed, 1 insertion(+)
     create mode 100644 a
    add a

    (cherry picked from commit 665c778231a1a52f3e2bd6f9c247bc9a8f7fe7b7)

    On branch pick
    You are currently cherry-picking commit e11e54c.
      (all conflicts fixed: run "git cherry-pick --continue")
      (use "git cherry-pick --skip" to skip this patch)
      (use "git cherry-pick --abort" to cancel the cherry-pick operation)

    nothing to commit, working tree clean
    The previous cherry-pick is now empty, possibly due to conflict resolution.
    If you wish to commit it anyway, use:

        git commit --allow-empty

    Otherwise, please use 'git cherry-pick --skip'
    [1]
    $ git status; git cherry-pick --skip; git cherry-pick topic
    On branch pick
    You are currently cherry-picking commit e11e54c.
      (all conflicts fixed: run "git cherry-pick --continue")
      (use "git cherry-pick --skip" to skip this patch)
      (use "git cherry-pick --abort" to cancel the cherry-pick operation)

    nothing to commit, working tree clean
    [pick 1fe4c81] six
     Author: Ada <ada@example.com>
     Date: Tue Nov 14 23:22:20 2023 +0100
     1 file changed, 1 insertion(+)
    On branch pick
    You are currently cherry-picking commit 89aa7eb.
      (all conflicts fixed: run "git cherry-pick --continue")
      (use "git cherry-pick --skip" to skip this patch)
      (use "git cherry-pick --abort" to cancel the cherry-pick operation)

    nothing to commit, working tree clean
    The previous cherry-pick is now empty, possibly due to conflict resolution.
    If you wish to commit it anyway, use:

        git commit --allow-empty

    Otherwise, please use 'git cherry-pick --skip'
    [1]
    $ git cherry-pick --allow-empty topic; git cherry-pick --empty=drop topic; git reset -q --hard main
    On branch pick
    You are currently cherry-picking commit 89aa7eb.
      (all conflicts fixed: run "git cherry-pick --continue")
      (use "git cherry-pick --skip" to skip this patch)
      (use "git cherry-pick --abort" to cancel the cherry-pick operation)

    nothing to commit, working tree clean
    The previous cherry-pick is now empty, possibly due to conflict resolution.
    If you wish to commit it anyway, use:

        git commit --allow-empty

    Otherwise, please use 'git cherry-pick --skip'
    dropping 89aa7eb76d205c1ec9df45dbd83d5c9029abeaf1 six -- patch contents already upstream
    $ git cherry-pick clash~1 fix; git status; git cherry-pick --abort; git log --oneline -1
    On branch pick
    You are currently cherry-picking commit e789b86.
      (all conflicts fixed: run "git cherry-pick --continue")
      (use "git cherry-pick --skip" to skip this patch)
      (use "git cherry-pick --abort" to cancel the cherry-pick operation)

    nothing to commit, working tree clean
    On branch pick
    You are currently cherry-picking commit e789b86.
      (all conflicts fixed: run "git cherry-pick --continue")
      (use "git cherry-pick --skip" to skip this patch)
      (use "git cherry-pick --abort" to cancel the cherry-pick operation)

    nothing to commit, working tree clean
    d2e9694 main goes on
    The previous cherry-pick is now empty, possibly due to conflict resolution.
    If you wish to commit it anyway, use:

        git commit --allow-empty

    Otherwise, please use 'git cherry-pick --skip'
    $ git cherry-pick -n topic~1; git status -s; git reset -q --hard && git cherry-pick -s -e topic~1; git log -1 --format=%B
    A  b
    main goes on

    error: Terminal is dumb, but EDITOR unset
    Please supply the message using either -m or -F option.
    $ git cherry-pick merges; git cherry-pick -m 1 merges; git cherry-pick nowhere
    error: your local changes would be overwritten by cherry-pick.
    hint: commit your changes or stash them to proceed.
    fatal: cherry-pick failed
    error: your local changes would be overwritten by cherry-pick.
    hint: commit your changes or stash them to proceed.
    fatal: cherry-pick failed
    fatal: bad revision 'nowhere'
    [128]
    $ git cherry main topic; git cherry -v topic main
    + 665c778231a1a52f3e2bd6f9c247bc9a8f7fe7b7
    + e11e54cc282368fa7832df396a64d0630ed0695b
    + 89aa7eb76d205c1ec9df45dbd83d5c9029abeaf1

## Revert

    $ git checkout -q topic && git revert --no-edit HEAD; git log -1 --format=%B; cat n
    [topic e2afaab] Revert "six"
     Author: Ada <ada@example.com>
     Date: Wed Nov 15 00:45:20 2023 +0100
     1 file changed, 1 deletion(-)
    Revert "six"

    This reverts commit 89aa7eb76d205c1ec9df45dbd83d5c9029abeaf1.

    1
    2
    3
    4
    5
    $ git revert --no-edit HEAD; git log -1 --format=%B; git revert -n HEAD HEAD~1; git status; git revert --abort
    [topic 09b45ad] Reapply "six"
     Author: Ada <ada@example.com>
     Date: Wed Nov 15 00:47:20 2023 +0100
     1 file changed, 1 insertion(+)
    Reapply "six"

    This reverts commit e2afaabb35a57b0fa2bb500e8745f319583599a3.

    On branch topic
    You are currently reverting commit e2afaab.
      (all conflicts fixed: run "git revert --continue")
      (use "git revert --skip" to skip this patch)
      (use "git revert --abort" to cancel the revert operation)

    nothing to commit, working tree clean
    $ echo 7 >> n && git commit -qam seven && git revert --no-edit HEAD~2; git diff; git revert --quit && git reset -q --hard && git revert --continue
    Auto-merging n
    CONFLICT (content): Merge conflict in n
    diff --cc n
    index 06e567b,b414108..0000000
    --- a/n
    +++ b/n
    @@@ -4,4 -4,3 +4,7 @@@
      4
      5
      6
    ++<<<<<<< HEAD
     +7
    ++=======
    ++>>>>>>> parent of e2afaab (Revert "six")
    error: could not revert e2afaab... Revert "six"
    hint: After resolving the conflicts, mark them with
    hint: "git add/rm <pathspec>", then run
    hint: "git revert --continue".
    hint: You can instead skip this commit with "git revert --skip".
    hint: To abort and get back to the state before "git revert",
    hint: run "git revert --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    error: no cherry-pick or revert in progress
    fatal: revert failed
    [128]

## Picking up where others left

    $ git replay --onto main topic~3..topic
    $ git range-diff main~1..topic main..topic; git range-diff topic~2 topic~1 topic
    1:  d2e9694 < -:  ------- main goes on
    2:  49e1e89 = 1:  49e1e89 Reapply "six"
    3:  4a3358c = 2:  4a3358c seven
    1:  49e1e89 = 1:  49e1e89 Reapply "six"
    -:  ------- > 2:  4a3358c seven
    $ git reflog -5; git log -g --oneline -3 topic
    4a3358c HEAD@{0}: replay --onto d2e9694c8afbad203522a51e99448a3b48895e00
    e7157f4 HEAD@{1}: reset: moving to HEAD
    e7157f4 HEAD@{2}: commit: seven
    09b45ad HEAD@{3}: reset: moving to 09b45ad2e88a48be8a3cbb8681747ed21e5fadc9
    09b45ad HEAD@{4}: revert: Reapply "six"
    4a3358c topic@{0}: replay --onto d2e9694c8afbad203522a51e99448a3b48895e00
    e7157f4 topic@{1}: commit: seven
    09b45ad topic@{2}: revert: Reapply "six"
