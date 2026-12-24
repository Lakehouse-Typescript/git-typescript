# Programs that git starts

<!-- only: disk reftable -->

    $ git init -q -b main && seq 3 > n && git add . && git commit -qm one

## Hooks

    $ mkdir .git/hooks && printf '#!/bin/sh\necho "$(basename $0) $*" >&2\ncat >&2 </dev/null\n' > hook && chmod +x hook && cp hook .git/hooks/pre-commit; cp hook .git/hooks/post-commit; cp hook .git/hooks/commit-msg; cp hook .git/hooks/prepare-commit-msg; cp hook .git/hooks/post-checkout; cp hook .git/hooks/pre-rebase; cp hook .git/hooks/post-merge; cp hook .git/hooks/reference-transaction; chmod +x .git/hooks/pre-commit; chmod +x .git/hooks/post-commit; chmod +x .git/hooks/commit-msg; chmod +x .git/hooks/prepare-commit-msg; chmod +x .git/hooks/post-checkout; chmod +x .git/hooks/pre-rebase; chmod +x .git/hooks/post-merge
    $ git commit --allow-empty -m two; git switch -c topic; git commit --allow-empty -m three --no-verify; git switch main; git merge topic; git rebase topic; git commit --amend -m again
    [main 0e51e29] two
     Author: Ada <ada@example.com>
    [topic fdae574] three
     Author: Ada <ada@example.com>
    Updating 0e51e29..fdae574
    Fast-forward
    Current branch main is up to date.
    On branch main
    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	hook

    No changes
    pre-commit 
    prepare-commit-msg .git/COMMIT_EDITMSG message
    commit-msg .git/COMMIT_EDITMSG
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    post-commit 
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    Switched to a new branch 'topic'
    post-checkout 0e51e29c7b30cb6bae1152df40d88fafc0f75b53 0e51e29c7b30cb6bae1152df40d88fafc0f75b53 1
    prepare-commit-msg .git/COMMIT_EDITMSG message
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    post-commit 
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    Switched to branch 'main'
    post-checkout fdae57423df6532531565c432d9172ad8c0c9521 0e51e29c7b30cb6bae1152df40d88fafc0f75b53 1
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    post-merge 0
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    pre-commit 
    You asked to amend the most recent commit, but doing so would make
    it empty. You can repeat your command with --allow-empty, or you can
    remove the commit entirely with "git reset HEAD^".
    [1]
    $ printf '#!/bin/sh\nexit 1\n' > .git/hooks/pre-commit; git commit --allow-empty -m no; printf '#!/bin/sh\necho changed > "$1"\n' > .git/hooks/commit-msg; git commit --allow-empty -m no --no-verify; rm .git/hooks/pre-commit; git commit --allow-empty -m no; git log -2 --format=%s
    [main b3fdc31] no
     Author: Ada <ada@example.com>
    [main b6115a7] changed
     Author: Ada <ada@example.com>
    changed
    no
    prepare-commit-msg .git/COMMIT_EDITMSG message
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    post-commit 
    prepare-commit-msg .git/COMMIT_EDITMSG message
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    post-commit 
    $ git hook run pre-commit; git hook run --ignore-missing pre-commit; git hook run post-commit -- a b; git hook list post-commit; git config set hook.mine.command 'echo from the config'; git config set hook.mine.event pre-commit; git hook list pre-commit; git commit --allow-empty -m configured; git config set hook.mine.enabled false; git hook run pre-commit
    hook from hookdir
    mine
    [main 81f588b] changed
     Author: Ada <ada@example.com>
    error: cannot find a hook named pre-commit
    post-commit a b
    from the config
    prepare-commit-msg .git/COMMIT_EDITMSG message
    hint: The '.git/hooks/reference-transaction' hook was ignored because it's not set as executable.
    hint: You can disable this warning with `git config set advice.ignoredHook false`.
    post-commit 
    $ rm .git/hooks; git status -s
    ?? hook

## Editors

    $ git config set core.editor 'printf "from an editor\n\nbody\n# comment\n" >'; git commit --allow-empty; git log -1 --format=%B; GIT_EDITOR=true git commit --allow-empty; GIT_EDITOR=false git commit --allow-empty; GIT_EDITOR=cat git commit --allow-empty -v --cleanup=scissors; git tag -a v1; git cat-file tag v1
    [main 4ad2018] from an editor
     Author: Ada <ada@example.com>
    from an editor

    body


    # ------------------------ >8 ------------------------
    # Do not modify or remove the line above.
    # Everything below it will be ignored.
    #
    # Author:    Ada <ada@example.com>
    #
    # On branch main
    # Untracked files:
    #	hook
    #
    object 4ad2018ca5b743d1e45aede3aba1e19f97f7ad43
    type commit
    tag v1
    tagger Grace <grace@example.com> 1700001920 +0100

    from an editor

    body
    Aborting commit due to empty commit message.
    error: there was a problem with the editor 'false'
    Please supply the message using either -m or -F option.
    Aborting commit due to empty commit message.
    $ GIT_EDITOR=cat git commit --amend; GIT_SEQUENCE_EDITOR=cat git rebase -i HEAD~2; git rebase -i --exec 'echo in between' HEAD~1; git rebase --exec false HEAD~1; git status; git rebase --abort; GIT_EDITOR=cat git notes add; GIT_EDITOR=cat git branch --edit-description
    On branch main
    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	hook

    No changes
    pick 81f588b # changed # empty
    pick 4ad2018 # from an editor # empty

    # Rebase b6115a7..4ad2018 onto b6115a7 (2 commands)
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
    interactive rebase in progress; onto 81f588b
    No commands done.
    Next commands to do (2 remaining commands):
       from an editor
       body
      (use "git rebase --edit-todo" to view and edit)
    You are currently editing a commit while rebasing branch 'main' on '81f588b'.
      (use "git commit --amend" to amend the current commit)
      (use "git rebase --continue" once you are satisfied with your changes)

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	hook

    nothing added to commit but untracked files present (use "git add" to track)

    #
    # Write/edit the notes for the following object:
    #
    # commit 4ad2018ca5b743d1e45aede3aba1e19f97f7ad43
    # Author: Ada <ada@example.com>
    # Date:   Tue Nov 14 23:40:20 2023 +0100
    #
    #     from an editor
    #     
    #     body

    # Please edit the description for the branch
    #   main
    # Lines starting with '#' will be stripped.
    You asked to amend the most recent commit, but doing so would make
    it empty. You can repeat your command with --allow-empty, or you can
    remove the commit entirely with "git reset HEAD^".
    Successfully rebased and updated refs/heads/main.
    error: invalid command 'from'
    error: invalid line 1: from an editor
    error: invalid command 'body'
    error: invalid line 3: body
    You can fix this with 'git rebase --edit-todo' and then run 'git rebase --continue'.
    Or you can abort the rebase with 'git rebase --abort'.
    fatal: It seems that there is already a rebase-merge directory, and
    I wonder if you are in the middle of another rebase.  If that is the
    case, please try
    	git rebase (--continue | --abort | --skip)
    If that is not the case, please
    	rm -fr ".git/rebase-merge"
    and run me again.  I am stopping in case you still have something
    valuable there.

    Removing note for object 4ad2018ca5b743d1e45aede3aba1e19f97f7ad43

## Differences and merges by others

    $ seq 4 > n; git -c diff.external='echo external $1 $3 $4 #' diff; git -c diff.external=false diff; git config set diff.up.textconv 'tr 0-9 a-j <'; echo 'n diff=up' > .gitattributes; git diff; git diff --no-textconv --stat; git log -p -1 -- n; git config set diff.up.command 'echo mine $1 $6 #'; git diff; git diff --no-ext-diff
    external n 01e79c32a8c99c557f0757da7cb6d65b3414466d 100644
    diff --git a/n b/n
    index 01e79c3..94ebaf9 100644
    --- a/n
    +++ b/n
    @@ -1,3 +1,4 @@
     b
     c
     d
    +e
     n | 1 +
     1 file changed, 1 insertion(+)
    commit 084169373b08b2bece362ff30bd850e6233c8c99
    Author: Ada <ada@example.com>
    Date:   Tue Nov 14 23:16:20 2023 +0100

        one

    diff --git a/n b/n
    new file mode 100644
    index 0000000..01e79c3
    --- /dev/null
    +++ b/n
    @@ -0,0 +1,3 @@
    +b
    +c
    +d
    mine n 0000000000000000000000000000000000000000
    diff --git a/n b/n
    index 01e79c3..94ebaf9 100644
    --- a/n
    +++ b/n
    @@ -1,3 +1,4 @@
     b
     c
     d
    +e
    fatal: external diff died, stopping at n
    $ rm .gitattributes; git difftool -y -x 'diff'; git config set difftool.t.cmd 'echo $LOCAL | wc -l; cat $REMOTE'; git difftool -y -t t; git difftool --tool-help | wc; git checkout -q n
    3a4
    > 4
    1
    1
    2
    3
    4
    34
    $ git switch -q -c left && printf '1\nl\n3\n' > n && git commit -qam left && git switch -q -c right HEAD~1 && printf '1\nr\n3\n' > n && git commit -qam right; echo 'n merge=mine' > .gitattributes; git config set merge.mine.driver 'cat %A %B > new; mv new %A; echo %P %L'; git merge left -m merged; cat n; git reset -q --hard HEAD~1; rm .gitattributes
    n 7
    Auto-merging n
    Merge made by the 'ort' strategy.
     n | 3 +++
     1 file changed, 3 insertions(+)
    1
    r
    3
    1
    l
    3
    $ git merge left; git config set mergetool.t.cmd 'cat $LOCAL $REMOTE > $MERGED'; git config set mergetool.t.trustExitCode true; git mergetool -y -t t; git status -s; cat n; git merge --abort; git clean -fdq
    Auto-merging n
    CONFLICT (content): Merge conflict in n
    Automatic merge failed; fix conflicts and then commit the result.
    Merging:
    n

    Normal merge conflict for 'n':
      {local}: modified file
      {remote}: modified file
    M  n
    ?? hook
    ?? n.orig
    1
    r
    3
    1
    l
    3

## Filters

    $ git config set filter.up.clean 'tr a-z A-Z'; git config set filter.up.smudge 'tr A-Z a-z'; echo '*.up filter=up' > .gitattributes; echo Text > a.up; git add a.up; git cat-file -p :a.up; rm a.up; git checkout a.up; cat a.up; git config set filter.up.clean false; echo x > a.up; git add a.up; git config set filter.up.required true; echo longer > a.up; git add a.up; git -c filter.up.clean= add a.up
    TEXT
    text
    Updated 1 path from the index
    error: external filter 'false' failed 1
    error: external filter 'false' failed
    error: external filter 'false' failed 1
    error: external filter 'false' failed
    fatal: a.up: clean filter 'up' failed
    fatal: a.up: clean filter 'up' failed
    [128]

## Finding by running

    $ git reset -q --hard; git clean -fdxq
    $ git switch -q -c long && echo 1 > m && git add . && git commit -qm c1 && echo 2 > m && git commit -qam c2 && echo 3 > m && git commit -qam c3 && echo 4 > m && git commit -qam c4 && echo 5 > m && git commit -qam c5
    $ git bisect start HEAD HEAD~4 && git bisect run sh -c 'test $(cat m) -lt 4'; git bisect log; git bisect reset; git bisect start HEAD HEAD~3; git bisect run sh -c 'exit 125'; git bisect reset; git bisect start HEAD HEAD~3; git bisect run sh -c 'exit 200'; git bisect reset
    Bisecting: 1 revision left to test after this (roughly 1 step)
    [7f946a6244a2400fa459244d2fe803c57b2f9b90] c3
    running 'sh' '-c' 'test $(cat m) -lt 4'
    Bisecting: 0 revisions left to test after this (roughly 0 steps)
    [f2d3827a889df948ae32eb42f89bb3170d21897d] c4
    running 'sh' '-c' 'test $(cat m) -lt 4'
    f2d3827a889df948ae32eb42f89bb3170d21897d is the first 'bad' commit
    commit f2d3827a889df948ae32eb42f89bb3170d21897d
    Author: Ada <ada@example.com>
    Date:   Wed Nov 15 00:40:20 2023 +0100

        c4

     m | 2 +-
     1 file changed, 1 insertion(+), 1 deletion(-)
    bisect found first 'bad' commit
    # bad: [627a6215d92a4d3d19523c959a240c0e1d010ebb] c5
    # good: [86342dfdc386e2f00a7f5fb5427726aa1efc3adb] c1
    git bisect start 'HEAD' 'HEAD~4'
    # good: [7f946a6244a2400fa459244d2fe803c57b2f9b90] c3
    git bisect good 7f946a6244a2400fa459244d2fe803c57b2f9b90
    # bad: [f2d3827a889df948ae32eb42f89bb3170d21897d] c4
    git bisect bad f2d3827a889df948ae32eb42f89bb3170d21897d
    # first 'bad' commit: [f2d3827a889df948ae32eb42f89bb3170d21897d] c4
    Bisecting: 0 revisions left to test after this (roughly 1 step)
    [f2d3827a889df948ae32eb42f89bb3170d21897d] c4
    running 'sh' '-c' 'exit 125'
    Bisecting: 1 revision left to test after this (roughly 1 step)
    [7f946a6244a2400fa459244d2fe803c57b2f9b90] c3
    running 'sh' '-c' 'exit 125'
    There are only 'skip'ped commits left to test.
    The first 'bad' commit could be any of:
    7f946a6244a2400fa459244d2fe803c57b2f9b90
    f2d3827a889df948ae32eb42f89bb3170d21897d
    627a6215d92a4d3d19523c959a240c0e1d010ebb
    We cannot bisect more!
    Bisecting: 0 revisions left to test after this (roughly 1 step)
    [f2d3827a889df948ae32eb42f89bb3170d21897d] c4
    running 'sh' '-c' 'exit 200'
    Previous HEAD position was f2d3827 c4
    Switched to branch 'long'
    error: bisect run cannot continue any more
    Previous HEAD position was 7f946a6 c3
    Switched to branch 'long'
    error: bisect run failed: exit code 200 from 'sh' '-c' 'exit 200' is < 0 or >= 128
    Previous HEAD position was f2d3827 c4
    Switched to branch 'long'
    $ git submodule foreach 'echo $name'; git for-each-ref --format='%(refname)' refs/heads --include-root-refs; git -c core.pager='sed s/^/p:/' -p log -1 --format=%s; git -c pager.branch='sed s/^/q:/' -p branch; git -c credential.helper='!echo username=me; echo password=x; #' credential fill <<
    > protocol=https
    > host=example.com
    refs/heads/left
    refs/heads/long
    refs/heads/main
    refs/heads/right
    refs/heads/topic
    c5
      left
    * long
      main
      right
      topic
    protocol=https
    host=example.com
    username=me
    password=x
