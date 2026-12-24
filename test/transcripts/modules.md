# Submodules that move and follow

<!-- only: disk reftable -->

    $ git config set --global protocol.file.allow always; git init -q -b main sub; cd sub; echo 1 > a; git add a; git commit -qm one; cd ..; git init -q -b main leaf; cd leaf; echo l > l; git add l; git commit -qm leaf; cd ../sub; git submodule --quiet add ../leaf inner; git commit -qm inner; cd ..; git init -q -b main top; cd top; git submodule --quiet add ../sub s; git commit -qm add; git submodule update -q --init --recursive; git submodule status --recursive; git submodule foreach --recursive 'echo "$name $sm_path $displaypath $toplevel"'; cd ..
     01f5b0b1bcbde7ff17964cf7d4be4e6afcf4f876 s (heads/main)
     087537ba858f6e94eb34053c0ea31bb60dd7af9d s/inner (heads/main)
    Entering 's'
    s s s /w/top
    Entering 's/inner'
    inner inner s/inner /w/top/s

    $ cd top; git mv s t; cat .gitmodules; git status -s; git commit -qm move; git submodule status; cat t/.git; git config get -f .git/modules/s/config core.worktree; git submodule sync --recursive; git submodule set-url t ../sub/; git submodule set-branch -b main t; git submodule set-branch -d t; git submodule summary; cd t; echo 2 > a; git commit -qam two; cd ..; git submodule summary; git diff --submodule=log; git diff --submodule=diff; git diff; git add t; git commit -qm 'use two'; git log -p --submodule -1 --format=%s; cd ..
    [submodule "s"]
    	path = t
    	url = ../sub
    M  .gitmodules
    R  s -> t
     01f5b0b1bcbde7ff17964cf7d4be4e6afcf4f876 t (heads/main)
    gitdir: ../.git/modules/s
    ../../../t
    Synchronizing submodule url for 't'
    Synchronizing submodule url for 't/inner'
    Synchronizing submodule url for 't'
    * t 01f5b0b...2acb0d4 (1):
      > two

    diff --git a/.gitmodules b/.gitmodules
    index e24f121..4ca585a 100644
    --- a/.gitmodules
    +++ b/.gitmodules
    @@ -1,3 +1,3 @@
     [submodule "s"]
     	path = t
    -	url = ../sub
    +	url = ../sub/
    Submodule t 01f5b0b..2acb0d4:
      > two
    diff --git a/.gitmodules b/.gitmodules
    index e24f121..4ca585a 100644
    --- a/.gitmodules
    +++ b/.gitmodules
    @@ -1,3 +1,3 @@
     [submodule "s"]
     	path = t
    -	url = ../sub
    +	url = ../sub/
    Submodule t 01f5b0b..2acb0d4:
    diff --git a/t/a b/t/a
    index d00491f..0cfbf08 100644
    --- a/t/a
    +++ b/t/a
    @@ -1 +1 @@
    -1
    +2
    diff --git a/.gitmodules b/.gitmodules
    index e24f121..4ca585a 100644
    --- a/.gitmodules
    +++ b/.gitmodules
    @@ -1,3 +1,3 @@
     [submodule "s"]
     	path = t
    -	url = ../sub
    +	url = ../sub/
    diff --git a/t b/t
    index 01f5b0b..2acb0d4 160000
    --- a/t
    +++ b/t
    @@ -1 +1 @@
    -Subproject commit 01f5b0b1bcbde7ff17964cf7d4be4e6afcf4f876
    +Subproject commit 2acb0d46618398cdfdd5cf90739f45bc1187cb0d
    use two

    Submodule t 01f5b0b..2acb0d4:
      > two

    $ cd top; git push --recurse-submodules=check ../nowhere main; git init -q --bare ../top.git; git remote add origin ../top.git; git push --recurse-submodules=check origin main; git -C t push -q origin HEAD:refs/heads/two; git push --recurse-submodules=on-demand origin main; git push --recurse-submodules=only origin main; cd ..; git clone -q --recurse-submodules top.git c; cd c; git submodule status --recursive; git -C ../sub checkout -q --detach; cd ../top/t; echo 3 > a; git commit -qam three; git push -q origin HEAD:main; cd ..; git commit -qam three; git push -q origin main; cd ../c; git pull -q --recurse-submodules; git submodule status; git fetch --recurse-submodules -j2; git submodule update --remote t; git status -s; git checkout --recurse-submodules -q HEAD~1; git submodule status; git reset -q --hard --recurse-submodules origin/main; git submodule status; cd ..
    fatal: '../nowhere' does not appear to be a git repository
    fatal: Could not read from remote repository.

    Please make sure you have the correct access rights
    and the repository exists.
    The following submodule paths contain changes that can
    not be found on any remote:
      t

    Please try

    	git push --recurse-submodules=on-demand

    or cd to the path and use

    	git push

    to push them to a remote.

    fatal: Aborting.
    fatal: the remote end hung up unexpectedly
    To ../top.git
     * [new branch]      main -> main
    Everything up-to-date
    warning: remote HEAD refers to nonexistent ref, unable to checkout
    Your configuration specifies to merge with the ref 'refs/heads/master'
    from the remote, but no such ref was fetched.
    error: pathspec 't' did not match any file(s) known to git
    error: pathspec 'HEAD~1' did not match any file(s) known to git
    fatal: gitfile does not point to a valid repository: .git
    fatal: could not reset submodule index

    $ cd c; git config set submodule.propagateBranches true; git config set submodule.recurse true; git branch topic; git -C t branch; git switch -q topic; git -C t branch; git branch topic; git branch -d topic; git config unset submodule.propagateBranches; git submodule deinit t; git submodule status; ls t; git submodule init; git submodule update --checkout; echo dirty > t/a; git submodule deinit t; git submodule deinit -f --all; git submodule update -q --init --merge; git submodule update --rebase --force; git grep --recurse-submodules -c .; git ls-files --recurse-submodules; git rm -q t; git submodule deinit -f t; git status -s; cd ..
    .git
    ?? .gitmodules
    ?? t/
    fatal: not a valid object name: 'master'
    fatal: gitfile does not point to a valid repository: /w/c/t/.git
    fatal: invalid reference: topic
    fatal: gitfile does not point to a valid repository: /w/c/t/.git
    fatal: not a valid object name: 'master'
    error: branch 'topic' not found
    error: pathspec 't' did not match any file(s) known to git
    error: pathspec 't' did not match any file(s) known to git
    fatal: pathspec 't' did not match any files
    error: pathspec 't' did not match any file(s) known to git

    $ git init -q -b main old; cd old; git init -q -b main in; git -C in commit -q --allow-empty -m in; git add in; git submodule add ./in in; git submodule absorbgitdirs; cat in/.git; git submodule status; git -C in rev-parse --show-superproject-working-tree --git-dir; git submodule add ../sub .git/x; git submodule add ../sub ../x; git submodule add --name '../bad' ../sub y; git submodule add -b nope ../sub y; git submodule add --depth 1 file://$PWD/../sub z; git -C z log --oneline; git submodule nonsense; git submodule foreach false; git submodule; cd ..
    /w/old
    .git
    01f5b0b inner
    warning: adding embedded git repository: in
    hint: You've added another git repository inside your current repository.
    hint: Clones of the outer repository will not contain the contents of
    hint: the embedded repository and will not know how to obtain it.
    hint: If you meant to add a submodule, use:
    hint:
    hint: 	git submodule add <url> in
    hint:
    hint: If you added this path by mistake, you can remove it from the
    hint: index with:
    hint:
    hint: 	git rm --cached in
    hint:
    hint: See "git help submodule" for more information.
    hint: Disable this message with "git config set --global advice.addEmbeddedRepo false"
    fatal: 'in' already exists in the index
    fatal: could not lookup name for submodule 'in'
    cat: EISDIR
    fatal: no submodule mapping found in .gitmodules for path 'in'
    Cloning into '/w/old/.git/x'...
    done.
    fatal: ../x: '../x' is outside repository at '/w/old'
    fatal: '../bad' is not a valid submodule name
    Cloning into '/w/old/y'...
    done.
    fatal: 'origin/nope' is not a commit and a branch 'nope' cannot be created from it
    fatal: unable to checkout submodule 'y'
    Cloning into '/w/old/z'...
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
    fatal: No url found for submodule path 'in' in .gitmodules
    fatal: no submodule mapping found in .gitmodules for path 'in'
