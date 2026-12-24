# History changed after the fact

<!-- only: disk reftable -->

    $ git init -q -b main; seq 5 > a; git add a; git commit -qm base; git tag base; seq 6 > a; git commit -qam six; echo b > b; git add b; git commit -qm b; echo bb > b; git commit -qam 'fixup! b'; seq 7 > a; git commit -qam seven; git commit -q --allow-empty -m 'squash! six' -m 'more words'; git branch stack HEAD~2; git switch -q -c side base; echo s > s; git add s; git commit -qm s; git switch -q main; git merge -q -m merged side; git switch -q -c work

    $ git config set core.editor :; git config set sequence.editor :; GIT_SEQUENCE_EDITOR=cat git rebase -i --autosquash --update-refs base; git log --graph --format='%s %D'; git rebase -i -r base; git log --graph --format=%s; git reset -q --hard main; git rebase -r --onto side base; git log --graph --format=%s; cat a
    pick bf58518 # six
    squash 30b0772 # squash! six # empty
    pick 20d895c # b
    fixup 2fd7e22 # fixup! b
    update-ref refs/heads/stack

    pick e5fa169 # seven
    pick b26669d # s
    update-ref refs/heads/side


    # Rebase 285b21c..ee74bee onto 285b21c (8 commands)
    #
    # Commands:
    # p, pick <commit> = use commit
    # r, reword <commit> = use commit, but edit the commit message
    # e, edit <commit> = use commit, but stop for amending
    # s, squash <commit> = use commit, but meld into previous commit
    # f, fixup [-C | -c] <commit> = like "squash" but keep only the previous
    #                    commit's log message, unless -C is used, in which case
    #                    keep only this commit's message; -c is same as -C but
    #                    opens the editor
    # x, exec <command> = run command (the rest of the line) using shell
    # b, break = stop here (continue rebase later with 'git rebase --continue')
    # d, drop <commit> = remove commit
    # l, label <label> = label current HEAD with a name
    # t, reset <label> = reset HEAD to a label
    # m, merge [-C <commit> | -c <commit>] <label> [# <oneline>]
    #         create a merge commit using the original merge commit's
    #         message (or the oneline, if no original merge commit was
    #         specified); use -c <commit> to reword the commit message
    # u, update-ref <ref> = track a placeholder for the <ref> to be updated
    #                       to this position in the new commits. The <ref> is
    #                       updated at the end of the rebase
    #
    # These lines can be re-ordered; they are executed from top to bottom.
    #
    # If you remove a line here THAT COMMIT WILL BE LOST.
    #
    # However, if you remove everything, the rebase will be aborted.
    #
    [detached HEAD 65d8dc5] six
     Author: Ada <ada@example.com>
     Date: Tue Nov 14 23:18:20 2023 +0100
     1 file changed, 1 insertion(+)
    * s HEAD -> work, side
    * seven 
    * b stack
    * six 
    * base tag: base
    * s
    * seven
    * b
    * six
    * base
    Auto-merging a
    CONFLICT (content): Merge conflict in a
    * s
    * seven
    * b
    * six
    * base
    1
    2
    3
    4
    5
    6
    <<<<<<< HEAD
    7
    =======
    >>>>>>> bf58518 (six)
    Rebasing (2/8)\rRebasing (3/8)\rRebasing (4/8)\rRebasing (5/8)\rRebasing (6/8)\rRebasing (7/8)\rRebasing (8/8)\rSuccessfully rebased and updated refs/heads/work.
    Updated the following refs with --update-refs:
    	refs/heads/side
    	refs/heads/stack
    Rebasing (1/6)\rRebasing (2/6)\rRebasing (3/6)\rRebasing (4/6)\rRebasing (5/6)\rRebasing (6/6)\rSuccessfully rebased and updated refs/heads/work.
    Rebasing (1/11)\rRebasing (2/11)\rRebasing (3/11)\rdropping b26669d08f73dc88cdfbd1264b0ef83cde091911 s -- patch contents already upstream
    Rebasing (4/11)\rRebasing (5/11)\rRebasing (6/11)\rerror: could not apply bf58518... six
    hint: Resolve all conflicts manually, mark them as resolved with
    hint: "git add/rm <conflicted_files>", then run "git rebase --continue".
    hint: You can instead skip this commit: run "git rebase --skip".
    hint: To abort and get back to the state before "git rebase", run "git rebase --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    Could not apply bf58518... # six

    $ git reset -q --hard main~1; git branch line; git replay --onto side base..line; git log --format=%s line; git replay --onto side --ref-action=print base..line; git replay --advance main base..side; git replay --contained --onto main base..line; git log --graph --format='%s %D' --all; git range-diff base..work base..line | cat; git range-diff --no-color --creation-factor=90 work...line; git cherry -v line work; git log --cherry-mark --left-right --format='%m %s' line...work; git merge -q -m again side; git log --remerge-diff -1 --format=%s
    squash! six
    seven
    fixup! b
    b
    six
    base
    * s side
    * seven 
    * b stack
    * six 
    | *   merged work, main
    | |\  
    | | * s 
    | |/  
    |/|   
    | * squash! six HEAD, line
    | * seven 
    | * fixup! b 
    | * b 
    | * six 
    |/  
    * base tag: base
    1:  bf58518 = 1:  bf58518 six
    2:  20d895c = 2:  20d895c b
    3:  2fd7e22 = 3:  2fd7e22 fixup! b
    4:  e5fa169 = 4:  e5fa169 seven
    5:  30b0772 = 5:  30b0772 squash! six
    6:  b26669d < -:  ------- s
    1:  b26669d < -:  ------- s
    + b26669d08f73dc88cdfbd1264b0ef83cde091911 s
    > merged
    > s
    again

    $ git reset -q --hard HEAD~1; git rebase --root --exec 'git log -1 --format=%s'; git rebase --exec false HEAD~1; git status; git rebase --continue; git rebase --keep-base base; git rebase --stat --no-ff HEAD~3; git rebase --onto line...side HEAD~2; git rebase --abort; git rebase nothing; git rebase --continue
    interactive rebase in progress; onto f637d8e
    Last commands done (6 commands done):
       reset onto
       pick bf58518 # six
      (see more in file .git/rebase-merge/done)
    Next commands to do (5 remaining commands):
       pick 20d895c # b
       pick 2fd7e22 # fixup! b
      (use "git rebase --edit-todo" to view and edit)
    You are currently editing a commit while rebasing branch 'work' on 'f637d8e'.
      (use "git commit --amend" to amend the current commit)
      (use "git rebase --continue" once you are satisfied with your changes)

    nothing to commit, working tree clean
    Auto-merging b
    CONFLICT (add/add): Merge conflict in b
    fatal: It seems that there is already a rebase-merge directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-merge"
    and run me again.  I am stopping in case you still have something
    valuable there.

    fatal: It seems that there is already a rebase-merge directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-merge"
    and run me again.  I am stopping in case you still have something
    valuable there.

    Rebasing (7/11)\rerror: could not apply 20d895c... b
    hint: Resolve all conflicts manually, mark them as resolved with
    hint: "git add/rm <conflicted_files>", then run "git rebase --continue".
    hint: You can instead skip this commit: run "git rebase --skip".
    hint: To abort and get back to the state before "git rebase", run "git rebase --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    Could not apply 20d895c... # b
    fatal: It seems that there is already a rebase-merge directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-merge"
    and run me again.  I am stopping in case you still have something
    valuable there.

    fatal: It seems that there is already a rebase-merge directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-merge"
    and run me again.  I am stopping in case you still have something
    valuable there.

    fatal: It seems that there is already a rebase-merge directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-merge"
    and run me again.  I am stopping in case you still have something
    valuable there.

    fatal: invalid upstream 'nothing'
    fatal: no rebase in progress
    [128]

    $ git rebase -s ours -X theirs side; git rebase --apply --whitespace=fix --committer-date-is-author-date HEAD~2; git log --format='%s %ad %cd' -2; git rebase --empty=keep --keep-empty HEAD~1; git rebase --reapply-cherry-picks HEAD~1; git rebase --no-verify --no-autosquash --no-rebase-merges HEAD~2; git rebase --apply --stat side; git log --oneline side..; git rebase --empty=nonsense side; git rebase --onto side --root --reset-author-date
    First, rewinding head to replay your work on top of it...
    Applying: s
    Patch is empty.
    s Tue Nov 14 23:27:20 2023 +0100 Tue Nov 14 23:27:20 2023 +0100
    seven Tue Nov 14 23:22:20 2023 +0100 Tue Nov 14 23:33:20 2023 +0100
    cae85b5 s
    warning: skipped previously applied commit bf58518
    warning: skipped previously applied commit e5fa169
    warning: skipped previously applied commit b26669d
    hint: use --reapply-cherry-picks to include skipped commits
    hint: Disable this message with "git config set --global advice.skippedCherryPicks false"
    Rebasing (1/3)\rdropping 20d895c1dc64da628642f78e0283088f0718bfb7 b -- patch contents already upstream
    Rebasing (2/3)\rdropping 2fd7e22d4eae04de8daeb8de2f5df502ed749c4d fixup! b -- patch contents already upstream
    Rebasing (3/3)\rSuccessfully rebased and updated refs/heads/work.
    hint: Resolve all conflicts manually, mark them as resolved with
    hint: "git add/rm <conflicted_files>", then run "git rebase --continue".
    hint: You can instead skip this commit: run "git rebase --skip".
    hint: To abort and get back to the state before "git rebase", run "git rebase --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    fatal: --keep-empty requires the merge backend
    fatal: It seems that there is already a rebase-apply directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-apply"
    and run me again.  I am stopping in case you still have something
    valuable there.

    fatal: It seems that there is already a rebase-apply directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-apply"
    and run me again.  I am stopping in case you still have something
    valuable there.

    fatal: It seems that there is already a rebase-apply directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-apply"
    and run me again.  I am stopping in case you still have something
    valuable there.

    fatal: unrecognized empty type 'nonsense'; valid values are "drop", "keep", and "stop".
    fatal: It seems that there is already a rebase-apply directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-apply"
    and run me again.  I am stopping in case you still have something
    valuable there.
    [128]

    $ git reset -q --hard side; seq 7 > a; git commit -qam big; echo x > a; echo y > b; git add b; git commit -qam both; git rebase -i HEAD~1 --exec 'echo no >> a'; git status -s; git rebase --continue; git checkout a; git rebase --continue; git history reword HEAD~1; git history reword --dry-run HEAD~1; git history fixup HEAD; git log --stat --format=%s -2; git history split HEAD < nothing; git history nonsense
    rebase in progress; onto 70e0fc8
    You are currently rebasing branch 'work' on '70e0fc8'.
      (all conflicts fixed: run "git rebase --continue")

    nothing to commit, working tree clean
    Applying: squash! six
    No changes - did you forget to use 'git add'?
    If there is nothing left to stage, chances are that something else
    already introduced the same changes; you might want to skip this patch.
    Applying: squash! six
    No changes - did you forget to use 'git add'?
    If there is nothing left to stage, chances are that something else
    already introduced the same changes; you might want to skip this patch.
    update HEAD d12c55026b7abd8b9fc740c183628081457a752f 0afc94e3b1914ef3e080cf2ade111b13a703c6d9
    update refs/heads/work af22372c95cc0953f9075a77669b7e80d07ba540 e7182464438883e35f1082aa5fdbc698fedf984c
    update refs/heads/side 3d0fb1f93eecbe58885fb8348747b907d15fd228 3f3cb86b596e35bceaf9559fceb37258c0b6bc13
    both

     a | 8 +-------
     b | 2 +-
     2 files changed, 2 insertions(+), 8 deletions(-)
    s

     s | 1 +
     1 file changed, 1 insertion(+)
    fatal: apply options and merge options cannot be used together
    hint: Resolve all conflicts manually, mark them as resolved with
    hint: "git add/rm <conflicted_files>", then run "git rebase --continue".
    hint: You can instead skip this commit: run "git rebase --skip".
    hint: To abort and get back to the state before "git rebase", run "git rebase --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    Updated 0 paths from the index
    hint: Resolve all conflicts manually, mark them as resolved with
    hint: "git add/rm <conflicted_files>", then run "git rebase --continue".
    hint: You can instead skip this commit: run "git rebase --skip".
    hint: To abort and get back to the state before "git rebase", run "git rebase --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    error: nothing to fixup: no staged changes
    nothing: no such file
    error: unknown subcommand: `nonsense'
    usage: git history drop <commit> [--dry-run] [--update-refs=(branches|head)] [--empty=(drop|keep|abort)] [--[no-]gpg-sign[=<key-id>]]
       or: git history fixup <commit> [--dry-run] [--update-refs=(branches|head)] [--reedit-message] [--empty=(drop|keep|abort)] [--[no-]gpg-sign[=<key-id>]]
       or: git history reword <commit> [--dry-run] [--update-refs=(branches|head)] [--[no-]gpg-sign[=<key-id>]]
       or: git history split <commit> [--dry-run] [--update-refs=(branches|head)] [--[no-]gpg-sign[=<key-id>]] [--] [<pathspec>...]
       or: git history squash [--dry-run] [--update-refs=(branches|head)] [--[no-]edit] [--[no-]gpg-sign[=<key-id>]] <revision-range>
    [129]
