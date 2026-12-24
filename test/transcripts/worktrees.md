# Several work trees

    $ git init -q -b main r && cd r && echo 1 > a && git add . && git commit -qm one && git branch topic
    $ git worktree add ../t topic; git worktree add ../new; git worktree add -b made ../made; git worktree add --detach ../d; git worktree add ../t; git worktree add ../x main; git worktree add ../y nothing; git worktree add --no-checkout -q --lock --reason why ../l -b locked
    HEAD is now at 8bafc8c one
    HEAD is now at 8bafc8c one
    HEAD is now at 8bafc8c one
    HEAD is now at 8bafc8c one
    Preparing worktree (checking out 'topic')
    Preparing worktree (new branch 'new')
    Preparing worktree (new branch 'made')
    Preparing worktree (detached HEAD 8bafc8c)
    Preparing worktree (new branch 't')
    fatal: '../t' already exists
    Preparing worktree (checking out 'main')
    fatal: 'main' is already used by worktree at '/w/r'
    fatal: invalid reference: nothing
    $ git worktree list; git worktree list --porcelain; git worktree list -v; git branch; git -C ../t status; git -C ../t rev-parse --git-dir --git-common-dir --show-toplevel; git switch topic; git branch -D made; git switch --ignore-other-worktrees topic; git switch main
    /w/r    8bafc8c [main]
    /w/d    8bafc8c (detached HEAD)
    /w/l    8bafc8c [locked] locked
    /w/made 8bafc8c [made]
    /w/new  8bafc8c [new]
    /w/t    8bafc8c [topic]
    worktree /w/r
    HEAD 8bafc8c380aa76784552da4c72b6d6fe9233a8ba
    branch refs/heads/main

    worktree /w/d
    HEAD 8bafc8c380aa76784552da4c72b6d6fe9233a8ba
    detached

    worktree /w/l
    HEAD 8bafc8c380aa76784552da4c72b6d6fe9233a8ba
    branch refs/heads/locked
    locked why

    worktree /w/made
    HEAD 8bafc8c380aa76784552da4c72b6d6fe9233a8ba
    branch refs/heads/made

    worktree /w/new
    HEAD 8bafc8c380aa76784552da4c72b6d6fe9233a8ba
    branch refs/heads/new

    worktree /w/t
    HEAD 8bafc8c380aa76784552da4c72b6d6fe9233a8ba
    branch refs/heads/topic

    /w/r    8bafc8c [main]
    /w/d    8bafc8c (detached HEAD)
    /w/l    8bafc8c [locked]
    	locked: why
    /w/made 8bafc8c [made]
    /w/new  8bafc8c [new]
    /w/t    8bafc8c [topic]
    + locked
    + made
    * main
    + new
      t
    + topic
    On branch topic
    nothing to commit, working tree clean
    /w/r/.git/worktrees/t
    /w/r/.git
    /w/t
    fatal: 'topic' is already used by worktree at '/w/t'
    error: cannot delete branch 'made' used by worktree at '/w/made'
    Switched to branch 'topic'
    Switched to branch 'main'
    $ git worktree lock ../t; git worktree lock ../t; git worktree remove ../t; git worktree unlock ../t; git worktree unlock ../t; echo x > ../t/u; git worktree remove ../t; git worktree remove -f ../t; git worktree move ../new ../newer; git worktree list; git worktree move ../newer ../d; git worktree remove ../nothing
    /w/r     8bafc8c [main]
    /w/d     8bafc8c (detached HEAD)
    /w/l     8bafc8c [locked] locked
    /w/made  8bafc8c [made]
    /w/newer 8bafc8c [new]
    fatal: '../t' is already locked
    fatal: cannot remove a locked working tree;
    use 'remove -f -f' to override or unlock first
    fatal: '../t' is not locked
    fatal: '../t' contains modified or untracked files, use --force to delete it
    fatal: '../nothing' is not a working tree
    [128]
    $ rm ../made && git worktree prune -n -v; git worktree list; git worktree prune -v; git worktree prune --expire=now; mv ../d ../e; git worktree repair ../e; git worktree list; git worktree unlock ../l; git -C ../l status -s; git worktree remove --force ../l; git worktree; git -C ../e worktree list
    /w/r       8bafc8c [main]
    /w/d       8bafc8c (detached HEAD)
    /w/d/newer 8bafc8c [new]
    /w/l       8bafc8c [locked] locked
    /w/made    8bafc8c [made] prunable
    /w/r       8bafc8c [main]
    /w/d/newer 8bafc8c [new] prunable
    /w/e       8bafc8c (detached HEAD)
    /w/l       8bafc8c [locked] locked
    D  a
    /w/r       8bafc8c [main]
    /w/d/newer 8bafc8c [new] prunable
    /w/e       8bafc8c (detached HEAD)
    Removing worktrees/made: gitdir file points to non-existent location
    Removing worktrees/made: gitdir file points to non-existent location
    repair: gitdir incorrect: /w/r/.git/worktrees/d/gitdir
    error: need a subcommand
    usage: git worktree add [-f] [--detach] [--checkout] [--lock [--reason <string>]]
                            [--orphan] [(-b | -B) <new-branch>] <path> [<commit-ish>]
       or: git worktree list [-v | --porcelain [-z]]
       or: git worktree lock [--reason <string>] <worktree>
       or: git worktree move <worktree> <new-path>
       or: git worktree prune [-n] [-v] [--expire <expire>]
       or: git worktree remove [-f] <worktree>
       or: git worktree repair [<path>...]
       or: git worktree unlock <worktree>
    $ git -C ../e commit -q --allow-empty -m "in e"; git reflog -1; git -C ../e reflog -1; git rev-parse main-worktree/HEAD worktrees/e/HEAD; git -C ../e config set extensions.worktreeConfig true; git config set extensions.worktreeConfig true; git -C ../e config set --worktree a.b e; git config get a.b; git -C ../e config get a.b; git worktree add --orphan ../o; git -C ../o status
    8bafc8c HEAD@{0}: checkout: moving from topic to main
    27c2b42 HEAD@{0}: commit: in e
    8bafc8c380aa76784552da4c72b6d6fe9233a8ba
    worktrees/e/HEAD
    e
    On branch o

    No commits yet

    nothing to commit (create/copy files and use "git add" to track)
    fatal: ambiguous argument 'worktrees/e/HEAD': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    Preparing worktree (new branch 'o')
