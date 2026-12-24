# Merging

    $ git init -q -b main
    $ seq 9 > n && echo a > a && git add . && git commit -qm base
    $ git checkout -q -b left && printf '1\n2\nleft\n4\n5\n6\n7\n8\n9\n' > n && echo l > l && git add . && git commit -qm left
    $ git checkout -q -b right main && printf '1\n2\n3\n4\n5\n6\n7\nright\n9\n' > n && git rm -q a && git add . && git commit -qm right
    $ git checkout -q -b clash main && printf '1\n2\nclash\n4\n5\n6\n7\n8\n9\n' > n && echo A >> a && git commit -qam clash

## Without conflicts

    $ git checkout -q main && git merge left; git merge left
    Updating de8659b..ac0c98a
    Fast-forward
     l | 1 +
     n | 2 +-
     2 files changed, 2 insertions(+), 1 deletion(-)
     create mode 100644 l
    Already up to date.
    $ git merge --no-ff right; git log --oneline --graph
    Auto-merging n
    Merge made by the 'ort' strategy.
     a | 1 -
     n | 2 +-
     2 files changed, 1 insertion(+), 2 deletions(-)
     delete mode 100644 a
    *   4db8fe6 Merge branch 'right'
    |\  
    | * 122129a right
    * | ac0c98a left
    |/  
    * de8659b base
    $ git reset -q --hard HEAD~1 && git merge --ff-only right
    hint: Diverging branches can't be fast-forwarded, you need to either:
    hint:
    hint: 	git merge --no-ff
    hint:
    hint: or:
    hint:
    hint: 	git rebase
    hint:
    hint: Disable this message with "git config set --global advice.diverging false"
    fatal: Not possible to fast-forward, aborting.
    [128]
    $ git merge --squash right; git status -s; git commit -m squashed; git reset -q --hard HEAD~1
    Auto-merging n
    Squash commit -- not updating HEAD
    D  a
    M  n
    [main 7342670] squashed
     Author: Ada <ada@example.com>
     2 files changed, 1 insertion(+), 2 deletions(-)
     delete mode 100644 a
    Automatic merge went well; stopped before committing as requested
    $ git merge --no-commit right; git status; git merge --abort; git status -s
    Auto-merging n
    On branch main
    All conflicts fixed but you are still merging.
      (use "git merge --continue" to conclude the merge)

    Changes to be committed:
    	deleted:    a
    	modified:   n

    Automatic merge went well; stopped before committing as requested
    $ git merge nothing; git merge
    merge: nothing - not something we can merge
    fatal: No remote for the current branch.
    [128]
    $ git merge -m "with a message" --log --stat right; git log -1 --format=%B
    Auto-merging n
    Merge made by the 'ort' strategy.
     a | 1 -
     n | 2 +-
     2 files changed, 1 insertion(+), 2 deletions(-)
     delete mode 100644 a
    with a message

    * right:
      right
    $ git reset -q --hard left && git merge -q left~1 && git merge -s ours -m "keep ours" clash; git diff HEAD~1 --stat; git reset -q --hard left
    Merge made by the 'ours' strategy.

## Conflicts

    $ git merge clash
    Auto-merging n
    CONFLICT (content): Merge conflict in n
    Automatic merge failed; fix conflicts and then commit the result.
    [1]
    $ git status
    On branch main
    You have unmerged paths.
      (fix conflicts and run "git merge --continue")
      (use "git merge --abort" to abort the merge)

    Changes to be committed:
    	modified:   a

    Unmerged paths:
      (use "git add <file>..." to mark resolution)
    	both modified:   n
    $ git status --porcelain=v2
    1 M. N... 100644 100644 100644 78981922613b2afb6025042ff6bd878ac1994e85 aa00f2f88ff89db044b6fc48a329fcbf59632cf5 a
    u UU N... 100644 100644 100644 100644 07193989308c972f8a2d0f1b3a15c29ea4ac565b 35fe4ac7b407b61387cca22166e8f023f1f312fa 0bb0ee6d3ca434adddcdbe3a2635e8d807dcaf21 n
    $ cat n
    1
    2
    <<<<<<< HEAD
    left
    =======
    clash
    >>>>>>> clash
    4
    5
    6
    7
    8
    9
    $ git diff; git diff --ours --stat; git diff --theirs; git diff --base --stat
    diff --cc n
    index 35fe4ac,0bb0ee6..0000000
    --- a/n
    +++ b/n
    @@@ -1,6 -1,6 +1,10 @@@
      1
      2
    ++<<<<<<< HEAD
     +left
    ++=======
    + clash
    ++>>>>>>> clash
      4
      5
      6
     n | Unmerged
     n | 4 ++++
     1 file changed, 4 insertions(+)
    * Unmerged path n
    diff --git a/n b/n
    index 0bb0ee6..ef0590c 100644
    --- a/n
    +++ b/n
    @@ -1,6 +1,10 @@
     1
     2
    +<<<<<<< HEAD
    +left
    +=======
     clash
    +>>>>>>> clash
     4
     5
     6
     n | Unmerged
     n | 6 +++++-
     1 file changed, 5 insertions(+), 1 deletion(-)
    $ git ls-files -u; git ls-files -s n
    100644 07193989308c972f8a2d0f1b3a15c29ea4ac565b 1	n
    100644 35fe4ac7b407b61387cca22166e8f023f1f312fa 2	n
    100644 0bb0ee6d3ca434adddcdbe3a2635e8d807dcaf21 3	n
    100644 07193989308c972f8a2d0f1b3a15c29ea4ac565b 1	n
    100644 35fe4ac7b407b61387cca22166e8f023f1f312fa 2	n
    100644 0bb0ee6d3ca434adddcdbe3a2635e8d807dcaf21 3	n
    $ git merge right; git commit -m early
    U	n
    error: Merging is not possible because you have unmerged files.
    hint: Fix them up in the work tree, and then use 'git add/rm <file>'
    hint: as appropriate to mark resolution and make a commit.
    fatal: Exiting because of an unresolved conflict.
    error: Committing is not possible because you have unmerged files.
    hint: Fix them up in the work tree, and then use 'git add/rm <file>'
    hint: as appropriate to mark resolution and make a commit.
    fatal: Exiting because of an unresolved conflict.
    [128]
    $ git checkout --conflict=diff3 n; cat n && git checkout --conflict=zdiff3 n; cat n
    1
    2
    <<<<<<< HEAD
    left
    ||||||| de8659b
    3
    =======
    clash
    >>>>>>> clash
    4
    5
    6
    7
    8
    9
    1
    2
    <<<<<<< HEAD
    left
    ||||||| de8659b
    3
    =======
    clash
    >>>>>>> clash
    4
    5
    6
    7
    8
    9
    Recreated 1 merge conflict
    Recreated 1 merge conflict
    $ git checkout --theirs n; cat n && git checkout --ours n; cat n && git checkout -m n
    1
    2
    clash
    4
    5
    6
    7
    8
    9
    1
    2
    left
    4
    5
    6
    7
    8
    9
    Updated 1 path from the index
    Updated 1 path from the index
    Recreated 1 merge conflict
    $ git log --merge --oneline; git merge --abort; git status -s
    fc84665 clash
    ac0c98a left
    $ git merge clash; printf 'resolved\n' > n; git merge --continue; git add n; GIT_EDITOR=: git merge --continue; git show --format='%s %p'; git log -1 --format=%B
    Auto-merging n
    CONFLICT (content): Merge conflict in n
    Automatic merge failed; fix conflicts and then commit the result.
    U	n
    [main c487aae] Merge branch 'clash'
     Author: Ada <ada@example.com>
    Merge branch 'clash' ac0c98a fc84665

    diff --cc n
    index 35fe4ac,0bb0ee6..2ab19ae
    --- a/n
    +++ b/n
    @@@ -1,9 -1,9 +1,1 @@@
    --1
    --2
    - left
     -clash
    --4
    --5
    --6
    --7
    --8
    --9
    ++resolved
    Merge branch 'clash'

    error: Committing is not possible because you have unmerged files.
    hint: Fix them up in the work tree, and then use 'git add/rm <file>'
    hint: as appropriate to mark resolution and make a commit.
    fatal: Exiting because of an unresolved conflict.
    $ git reset -q --hard left && git merge -X ours clash; cat n && git reset -q --hard left && git merge -X theirs -m theirs clash; cat n
    Auto-merging n
    Merge made by the 'ort' strategy.
     a | 1 +
     1 file changed, 1 insertion(+)
    1
    2
    left
    4
    5
    6
    7
    8
    9
    Auto-merging n
    Merge made by the 'ort' strategy.
     a | 1 +
     n | 2 +-
     2 files changed, 2 insertions(+), 1 deletion(-)
    1
    2
    clash
    4
    5
    6
    7
    8
    9
    $ git reset -q --hard left && git merge --quit && git merge --continue; git merge --abort
    fatal: There is no merge in progress (MERGE_HEAD missing).
    fatal: There is no merge to abort (MERGE_HEAD missing).
    [128]

## A file removed here and changed there

    $ git checkout -q right && git merge clash
    CONFLICT (modify/delete): a deleted in HEAD and modified in clash.  Version clash of a left in tree.
    Auto-merging n
    Automatic merge failed; fix conflicts and then commit the result.
    [1]
    $ git status -s; ls && git rm -q a && git status; git merge --abort
    DU a
    M  n
    .git
    a
    n
    On branch right
    All conflicts fixed but you are still merging.
      (use "git merge --continue" to conclude the merge)

    Changes to be committed:
    	modified:   n

## Renames

    $ git checkout -q -b moved main~0 && git mv n numbers && mkdir dir && git mv a dir/a; git commit -qm moved
    $ git merge -m "through a rename" right
    CONFLICT (rename/delete): a renamed to dir/a in HEAD, but deleted in right.
    Auto-merging numbers
    Automatic merge failed; fix conflicts and then commit the result.
    [1]
    $ git status -s; git reset -q --hard && git merge -X no-renames right; git merge --abort
    UD dir/a
    M  numbers
    CONFLICT (modify/delete): n deleted in HEAD and modified in right.  Version right of n left in tree.
    Automatic merge failed; fix conflicts and then commit the result.
    $ git checkout -q -b both main && git mv n other; git commit -qm "moved elsewhere" && git merge moved
    CONFLICT (rename/rename): n renamed to other in HEAD and to numbers in moved.
    Automatic merge failed; fix conflicts and then commit the result.
    [1]
    $ git ls-files -s; git reset -q --hard
    100644 78981922613b2afb6025042ff6bd878ac1994e85 0	dir/a
    100644 1f9d725a9de833a65966881dce2e907b86e72c5e 0	l
    100644 35fe4ac7b407b61387cca22166e8f023f1f312fa 1	n
    100644 35fe4ac7b407b61387cca22166e8f023f1f312fa 3	numbers
    100644 35fe4ac7b407b61387cca22166e8f023f1f312fa 2	other

## More than two

    $ git checkout -q -b x1 main && echo 1 > x1 && git add . && git commit -qm x1 && git checkout -q -b x2 main && echo 2 > x2 && git add . && git commit -qm x2 && git checkout -q main
    $ git merge x1 x2; git log --oneline --graph -4; git cat-file -p HEAD
    Fast-forwarding to: x1
    Trying simple merge with x2
    Merge made by the 'octopus' strategy.
     x1 | 1 +
     x2 | 1 +
     2 files changed, 2 insertions(+)
     create mode 100644 x1
     create mode 100644 x2
    *   114ecee Merge branches 'x1' and 'x2'
    |\  
    | * 73e30e3 x2
    * | e04fb4b x1
    |/  
    * ac0c98a left
    tree 499978c38b351b5816a61b55b28bd6c4da1c954d
    parent e04fb4b24f0eda679d851382df72191ef6f3b802
    parent 73e30e3e87e9a186d1c26c51ad1e577084b297be
    author Ada <ada@example.com> 1700005880 +0100
    committer Grace <grace@example.com> 1700005880 +0100

    Merge branches 'x1' and 'x2'
    $ git merge clash left right
    Trying simple merge with clash
    Simple merge did not work, trying automatic merge.
    Auto-merging n
    Automated merge did not work.
    Should not be doing an octopus.
    ERROR: content conflict in n
    fatal: merge program failed
    Merge with strategy octopus failed.
    [2]

## Without a work tree

    $ git merge-tree --write-tree left right
    675daae572dee02c61619b9869833e26a10de4b7
    $ git merge-tree --write-tree --messages --name-only left clash
    f98b23886f462f18cd93d457f384eb7c8585a0cf
    n

    Auto-merging n
    CONFLICT (content): Merge conflict in n
    [1]
    $ git merge-tree --write-tree -z left clash | nul
    f98b23886f462f18cd93d457f384eb7c8585a0cf
    100644 07193989308c972f8a2d0f1b3a15c29ea4ac565b 1	n
    100644 35fe4ac7b407b61387cca22166e8f023f1f312fa 2	n
    100644 0bb0ee6d3ca434adddcdbe3a2635e8d807dcaf21 3	n

    1
    n
    Auto-merging
    Auto-merging n

    1
    n
    CONFLICT (contents)
    CONFLICT (content): Merge conflict in n
    $ git merge-tree $(git merge-base left clash) left clash
    merged
      result 100644 aa00f2f88ff89db044b6fc48a329fcbf59632cf5 a
      our    100644 78981922613b2afb6025042ff6bd878ac1994e85 a
    @@ -1 +1,2 @@
     a
    +A
    changed in both
      base   100644 07193989308c972f8a2d0f1b3a15c29ea4ac565b n
      our    100644 35fe4ac7b407b61387cca22166e8f023f1f312fa n
      their  100644 0bb0ee6d3ca434adddcdbe3a2635e8d807dcaf21 n
    @@ -1,6 +1,10 @@
     1
     2
    +<<<<<<< .our
     left
    +=======
    +clash
    +>>>>>>> .their
     4
     5
     6
    $ git merge-tree --stdin <<
    > left right
    > left clash
    1\0675daae572dee02c61619b9869833e26a10de4b7\0\00\0f98b23886f462f18cd93d457f384eb7c8585a0cf\0100644 07193989308c972f8a2d0f1b3a15c29ea4ac565b 1	n\0100644 35fe4ac7b407b61387cca22166e8f023f1f312fa 2	n\0100644 0bb0ee6d3ca434adddcdbe3a2635e8d807dcaf21 3	n\0\01\0n\0Auto-merging\0Auto-merging n
    \01\0n\0CONFLICT (contents)\0CONFLICT (content): Merge conflict in n
    \0\0\
    $ git merge-base left right; git merge-base --all main x1; git merge-base --octopus left right x1; git merge-base --is-ancestor left right && echo no
    de8659b80d7dbec7093c3f3e24c7bbb924a22aed
    e04fb4b24f0eda679d851382df72191ef6f3b802
    de8659b80d7dbec7093c3f3e24c7bbb924a22aed
    [1]
    $ git merge-base --independent left main x1; git merge-base --fork-point main x1
    114ecee89444a2be2825a5af1228cf45dc3079d5
    [1]

## Single files

    $ seq 5 > base && printf '1\nA\n3\n4\n5\n' > one && printf '1\nB\n3\n4\n5\n6\n' > two
    $ git merge-file -p one base two
    1
    <<<<<<< one
    A
    =======
    B
    >>>>>>> two
    3
    4
    5
    6
    [1]
    $ git merge-file -p --diff3 -L mine -L old -L yours one base two
    1
    <<<<<<< mine
    A
    ||||||| old
    2
    =======
    B
    >>>>>>> yours
    3
    4
    5
    6
    [1]
    $ git merge-file -p --union one base two; git merge-file -p --ours one base two; git merge-file --marker-size=3 one base two; cat one
    1
    A
    B
    3
    4
    5
    6
    1
    A
    3
    4
    5
    6
    1
    <<< one
    A
    ===
    B
    >>> two
    3
    4
    5
    6

## Remembering a resolution

    $ git config rerere.enabled true; git checkout -q left && git merge clash
    Auto-merging n
    CONFLICT (content): Merge conflict in n
    Automatic merge failed; fix conflicts and then commit the result.
    Recorded preimage for 'n'
    [1]
    $ git rerere status; git rerere diff && printf '1\n2\nleft and clash\n4\n5\n6\n7\n8\n9\n' > n && git rerere diff; git commit -qam merged
    n
    --- a/n
    +++ b/n
    @@ -1,10 +1,10 @@
     1
     2
    -<<<<<<<
    -clash
    -=======
    +<<<<<<< HEAD
     left
    ->>>>>>>
    +=======
    +clash
    +>>>>>>> clash
     4
     5
     6
    --- a/n
    +++ b/n
    @@ -1,10 +1,6 @@
     1
     2
    -<<<<<<<
    -clash
    -=======
    -left
    ->>>>>>>
    +left and clash
     4
     5
     6
    Recorded resolution for 'n'.
    $ git reset -q --hard HEAD~1 && git merge clash
    Auto-merging n
    CONFLICT (content): Merge conflict in n
    Automatic merge failed; fix conflicts and then commit the result.
    Resolved 'n' using previous resolution.
    [1]
    $ cat n && git rerere remaining; git rerere forget n; git rerere clear; git merge --abort
    1
    2
    left and clash
    4
    5
    6
    7
    8
    9
    Updated preimage for 'n'
    Forgot resolution for 'n'

## Unrelated histories

    $ git checkout -q --orphan alone && git commit -qm alone && git merge main; git merge --allow-unrelated-histories main -m joined; git log --oneline -1
    Merge made by the 'ort' strategy.
     x1 | 1 +
     x2 | 1 +
     2 files changed, 2 insertions(+)
     create mode 100644 x1
     create mode 100644 x2
    eff6974 joined
    fatal: refusing to merge unrelated histories
