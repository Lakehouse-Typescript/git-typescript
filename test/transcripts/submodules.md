# Repositories in repositories

<!-- only: disk -->

    $ git config set --global protocol.file.allow always; git init -q -b main sub && cd sub && echo 1 > s && git add . && git commit -qm "sub one" && cd .. && git init -q -b main super && cd super && echo a > a && git add . && git commit -qm one
    $ git submodule add ../sub lib/sub; git submodule add ../sub lib/sub; git status -s; cat .gitmodules; git diff --cached; git diff --cached --submodule; git commit -m "add a submodule"; git ls-files -s; git submodule; git submodule status --cached; git config list --local | grep submodule
    A  .gitmodules
    A  lib/sub
    [submodule "lib/sub"]
    	path = lib/sub
    	url = ../sub
    diff --git a/.gitmodules b/.gitmodules
    new file mode 100644
    index 0000000..5f81017
    --- /dev/null
    +++ b/.gitmodules
    @@ -0,0 +1,3 @@
    +[submodule "lib/sub"]
    +	path = lib/sub
    +	url = ../sub
    diff --git a/lib/sub b/lib/sub
    new file mode 160000
    index 0000000..98a73f0
    --- /dev/null
    +++ b/lib/sub
    @@ -0,0 +1 @@
    +Subproject commit 98a73f06bbde756a53a5811d85aa82b94aae03f8
    diff --git a/.gitmodules b/.gitmodules
    new file mode 100644
    index 0000000..5f81017
    --- /dev/null
    +++ b/.gitmodules
    @@ -0,0 +1,3 @@
    +[submodule "lib/sub"]
    +	path = lib/sub
    +	url = ../sub
    Submodule lib/sub 0000000...98a73f0 (new submodule)
    [main 27787dc] add a submodule
     Author: Ada <ada@example.com>
     2 files changed, 4 insertions(+)
     create mode 100644 .gitmodules
     create mode 160000 lib/sub
    100644 5f8101764e562926f0d7b04cb007e4e9135c23c4 0	.gitmodules
    100644 78981922613b2afb6025042ff6bd878ac1994e85 0	a
    160000 98a73f06bbde756a53a5811d85aa82b94aae03f8 0	lib/sub
     98a73f06bbde756a53a5811d85aa82b94aae03f8 lib/sub (heads/main)
     98a73f06bbde756a53a5811d85aa82b94aae03f8 lib/sub (heads/main)
    submodule.lib/sub.url=/w/sub
    submodule.lib/sub.active=true
    Cloning into '/w/super/lib/sub'...
    done.
    fatal: 'lib/sub' already exists in the index
    $ cd ..; git clone -q super copy && cd copy && git submodule status; ls lib/sub; git submodule init; git submodule update; git submodule update; git submodule status; cd ..; git clone -q --recurse-submodules super whole; ls whole/lib/sub; cd super
    -98a73f06bbde756a53a5811d85aa82b94aae03f8 lib/sub
    Submodule path 'lib/sub': checked out '98a73f06bbde756a53a5811d85aa82b94aae03f8'
     98a73f06bbde756a53a5811d85aa82b94aae03f8 lib/sub (heads/main)
    .git
    s
    Submodule 'lib/sub' (/w/sub) registered for path 'lib/sub'
    Cloning into '/w/copy/lib/sub'...
    done.
    $ git -C lib/sub commit -q --allow-empty -m "sub two"; git status; git diff; git diff --submodule=log; git diff --submodule=diff; git diff --ignore-submodules; git submodule summary; git add lib/sub; git commit -qm "sub moves"; git show --submodule --format=%s
    On branch main
    Changes not staged for commit:
      (use "git add <file>..." to update what will be committed)
      (use "git restore <file>..." to discard changes in working directory)
    	modified:   lib/sub (new commits)

    no changes added to commit (use "git add" and/or "git commit -a")
    diff --git a/lib/sub b/lib/sub
    index 98a73f0..908fccd 160000
    --- a/lib/sub
    +++ b/lib/sub
    @@ -1 +1 @@
    -Subproject commit 98a73f06bbde756a53a5811d85aa82b94aae03f8
    +Subproject commit 908fccdbf3ffc7e08f51b734e32aa68929e79533
    Submodule lib/sub 98a73f0..908fccd:
      > sub two
    Submodule lib/sub 98a73f0..908fccd:
    * lib/sub 98a73f0...908fccd (1):
      > sub two

    sub moves

    Submodule lib/sub 98a73f0..908fccd:
      > sub two
    $ echo dirty >> lib/sub/s; git status -s; git diff; git status --ignore-submodules=dirty -s; git submodule update; git submodule update --force; git submodule status; cat lib/sub/s; git -C lib/sub switch -q main 2>&1; git submodule foreach 'echo $name $sm_path $displaypath; git status -s'; git submodule foreach --quiet false
     m lib/sub
    diff --git a/lib/sub b/lib/sub
    --- a/lib/sub
    +++ b/lib/sub
    @@ -1 +1 @@
    -Subproject commit 908fccdbf3ffc7e08f51b734e32aa68929e79533
    +Subproject commit 908fccdbf3ffc7e08f51b734e32aa68929e79533-dirty
    Submodule path 'lib/sub': checked out '908fccdbf3ffc7e08f51b734e32aa68929e79533'
     908fccdbf3ffc7e08f51b734e32aa68929e79533 lib/sub (heads/main)
    1
    Entering 'lib/sub'
    lib/sub lib/sub lib/sub
    fatal: run_command returned non-zero status for lib/sub
    .
    [128]
    $ git submodule set-url lib/sub ../other; git submodule sync; git submodule set-url lib/sub ../sub; git submodule set-branch --branch main lib/sub; cat .gitmodules; git submodule update --remote; git status -s; git submodule absorbgitdirs; git submodule deinit lib/sub; git submodule deinit -f --all; git status -s; ls lib/sub
    Synchronizing submodule url for 'lib/sub'
    Synchronizing submodule url for 'lib/sub'
    Synchronizing submodule url for 'lib/sub'
    [submodule "lib/sub"]
    	path = lib/sub
    	url = ../sub
    	branch = main
    Submodule path 'lib/sub': checked out '98a73f06bbde756a53a5811d85aa82b94aae03f8'
     M .gitmodules
     M lib/sub
    Cleared directory 'lib/sub'
    Submodule 'lib/sub' (../sub) unregistered for path 'lib/sub'
     M .gitmodules
    fatal: please stage your changes to .gitmodules or stash them to proceed
    fatal: Submodule work tree 'lib/sub' contains local modifications; use '-f' to discard them
    $ git submodule update --init --recursive -q; git mv lib/sub moved; git status -s; git rm -q moved; git rm -q -f moved; cat .gitmodules; git status -s; ls .git/modules/lib; git submodule nonsense; git submodule add -b main --name n -f ../sub again; git submodule status nothing; git grep --recurse-submodules -n 1
     M .gitmodules
    [submodule "lib/sub"]
    	path = lib/sub
    	url = ../sub
    	branch = main
     M .gitmodules
    sub
    again/s:1:1
    lib/sub/s:1:1
    warning: could not look up configuration 'remote.origin.url'. Assuming this repository is its own authoritative upstream.
    fatal: Please stage your changes to .gitmodules or stash them to proceed
    fatal: pathspec 'moved' did not match any files
    fatal: pathspec 'moved' did not match any files
    usage: git submodule [--quiet] [--cached]
       or: git submodule [--quiet] add [-b <branch>] [-f|--force] [--name <name>] [--reference <repository>] [--] <repository> [<path>]
       or: git submodule [--quiet] status [--cached] [--recursive] [--] [<path>...]
       or: git submodule [--quiet] init [--] [<path>...]
       or: git submodule [--quiet] deinit [-f|--force] (--all| [--] <path>...)
       or: git submodule [--quiet] update [--init [--filter=<filter-spec>]] [--remote] [-N|--no-fetch] [-f|--force] [--checkout|--merge|--rebase] [--[no-]recommend-shallow] [--reference <repository>] [--recursive] [--[no-]single-branch] [--] [<path>...]
       or: git submodule [--quiet] set-branch (--default|--branch <branch>) [--] <path>
       or: git submodule [--quiet] set-url [--] <path> <newurl>
       or: git submodule [--quiet] summary [--cached|--files] [--summary-limit <n>] [commit] [--] [<path>...]
       or: git submodule [--quiet] foreach [--recursive] <command>
       or: git submodule [--quiet] sync [--recursive] [--] [<path>...]
       or: git submodule [--quiet] absorbgitdirs [--] [<path>...]
    Cloning into '/w/super/again'...
    done.
    error: pathspec 'nothing' did not match any file(s) known to git
