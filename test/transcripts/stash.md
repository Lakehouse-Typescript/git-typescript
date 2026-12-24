# Setting work aside

    $ git init -q -b main && echo 1 > a && echo 1 > b && git add . && git stash; git commit -qm one && git stash
    No local changes to save
    You do not have the initial commit yet
    $ echo 2 >> a && echo 2 >> b && git add b && echo new > new && git stash; git status -s; git stash list
    Saved working directory and index state WIP on main: 1129882 one
    ?? new
    stash@{0}: WIP on main: 1129882 one
    $ git stash show; git stash show -p stash@{0}; git stash pop; git stash list
     a | 1 +
     b | 1 +
     2 files changed, 2 insertions(+)
    diff --git a/a b/a
    index d00491f..1191247 100644
    --- a/a
    +++ b/a
    @@ -1 +1,2 @@
     1
    +2
    diff --git a/b b/b
    index d00491f..1191247 100644
    --- a/b
    +++ b/b
    @@ -1 +1,2 @@
     1
    +2
    On branch main
    Changes not staged for commit:
      (use "git add <file>..." to update what will be committed)
      (use "git restore <file>..." to discard changes in working directory)
    	modified:   a
    	modified:   b

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	new

    no changes added to commit (use "git add" and/or "git commit -a")
    Dropped refs/stash@{0} (2eb5dd3b1176ad715e53d4435976389cfcddedde)
    $ git stash push -m "with a name"; git stash apply --index; git status -s; git reset -q --hard
    Saved working directory and index state On main: with a name
    On branch main
    Changes not staged for commit:
      (use "git add <file>..." to update what will be committed)
      (use "git restore <file>..." to discard changes in working directory)
    	modified:   a
    	modified:   b

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	new

    no changes added to commit (use "git add" and/or "git commit -a")
     M a
     M b
    ?? new
    $ echo 3 > a && git stash push -u -q && ls && git stash list; git stash show --include-untracked --stat; git stash show --only-untracked --name-only
    .git
    a
    b
    stash@{0}: WIP on main: 1129882 one
    stash@{1}: On main: with a name
     a   | 2 +-
     new | 1 +
     2 files changed, 2 insertions(+), 1 deletion(-)
    new
    $ git stash pop; git stash push -- b; git status -s; git stash push -- a; git status -s; git stash list
    On branch main
    Changes not staged for commit:
      (use "git add <file>..." to update what will be committed)
      (use "git restore <file>..." to discard changes in working directory)
    	modified:   a

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	new

    no changes added to commit (use "git add" and/or "git commit -a")
    Dropped refs/stash@{0} (44586c07547ae87850facbeeed9348b44608ce75)
    No local changes to save
     M a
    ?? new
    Saved working directory and index state WIP on main: 1129882 one
    ?? new
    stash@{0}: WIP on main: 1129882 one
    stash@{1}: On main: with a name
    $ git stash drop; git stash drop stash@{5}; git stash drop nonsense
    Dropped refs/stash@{0} (f7a8b7db5ac6123adb94bf84256f9b4859c8c5df)
    fatal: log for 'stash' only has 1 entries
    error: nonsense is not a valid reference
    [128]
    $ echo conflicting > a && git commit -qam other && git stash pop; git status; cat a && git reset -q --hard && git stash list
    Auto-merging a
    CONFLICT (content): Merge conflict in a
    On branch main
    Changes to be committed:
      (use "git restore --staged <file>..." to unstage)
    	modified:   b

    Unmerged paths:
      (use "git restore --staged <file>..." to unstage)
      (use "git add <file>..." to mark resolution)
    	both modified:   a

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	new

    The stash entry is kept in case you need it again.
    On branch main
    Changes to be committed:
      (use "git restore --staged <file>..." to unstage)
    	modified:   b

    Unmerged paths:
      (use "git restore --staged <file>..." to unstage)
      (use "git add <file>..." to mark resolution)
    	both modified:   a

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	new

    <<<<<<< Updated upstream
    conflicting
    =======
    1
    2
    >>>>>>> Stashed changes
    stash@{0}: On main: with a name
    $ echo s > s && git add s && echo w >> b && git stash push --staged; git status -s; git stash push --keep-index; git stash branch fresh; git status -s
    Saved working directory and index state WIP on main: 5128d06 other
     M b
    ?? new
    Saved working directory and index state WIP on main: 5128d06 other
    On branch fresh
    Changes not staged for commit:
      (use "git add <file>..." to update what will be committed)
      (use "git restore <file>..." to discard changes in working directory)
    	modified:   b

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	new

    no changes added to commit (use "git add" and/or "git commit -a")
    Dropped refs/stash@{0} (a019eb6472cd2a5948789150ad9dec13e86271d5)
     M b
    ?? new
    Switched to a new branch 'fresh'
    $ git stash -k; git stash create && X=$(git stash create) && git reset -q --hard && git stash store -m stored $X; git stash list
    Saved working directory and index state WIP on fresh: 5128d06 other
    stash@{0}: WIP on fresh: 5128d06 other
    stash@{1}: WIP on main: 5128d06 other
    stash@{2}: On main: with a name
    Cannot update refs/stash with 
    $ git stash export --print; git stash clear; git stash list; git stash pop; git stash apply; git stash show
    b811a4ed7c36093a769034f7dadfeed9252b51bf
    No stash entries found.
    No stash entries found.
    No stash entries found.
    [128]
    $ echo x > sub && git stash push nope; git stash save "old style"; git stash list; git log --oneline --graph --all | head -8
    No local changes to save
    * 5128d06 other
    * 1129882 one
    error: pathspec ':(prefix:0)nope' did not match any file(s) known to git
    Did you forget to 'git add'?
