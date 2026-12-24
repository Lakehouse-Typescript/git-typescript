# Refs in tables

<!-- only: reftable -->

    $ git init -b main w; cd w; git commit -q --allow-empty -m one; git config list --local; git rev-parse --show-ref-format; ls .git/reftable | wc; cat .git/HEAD; git branch f/x; git branch f; git branch f/x/y; git tag -a -m x t; git show-ref -d
    Initialized empty Git repository in /w/w/.git/
    extensions.refstorage=reftable
    core.repositoryformatversion=1
    core.filemode=true
    core.bare=false
    core.logallrefupdates=true
    reftable
    2
    ref: refs/heads/.invalid
    210698b97c3550b444ef2165f7752604ef7bdb03 refs/heads/f/x
    210698b97c3550b444ef2165f7752604ef7bdb03 refs/heads/main
    3b28bbcbe7b7c9488cc66317125a27e41d3b7e77 refs/tags/t
    210698b97c3550b444ef2165f7752604ef7bdb03 refs/tags/t^{}
    fatal: 'refs/heads/f/x' exists; cannot create 'refs/heads/f'
    fatal: 'refs/heads/f/x' exists; cannot create 'refs/heads/f/x/y'
    $ git pack-refs; ls .git/reftable | wc; git reflog; git branch -m f/x g; git reflog show g; git branch -D g; git reflog show g; git stash; git refs verify; git refs migrate --ref-format=reftable; git refs migrate --ref-format=files; git show-ref; git rev-parse --show-ref-format; git refs migrate --ref-format=reftable; git show-ref; git reflog; git refs list; git refs exists refs/heads/main; git refs optimize
    2
    210698b HEAD@{0}: commit (initial): one
    210698b g@{0}: Branch: renamed refs/heads/f/x to refs/heads/g
    210698b g@{2}: branch: Created from main
    Deleted branch g (was 210698b).
    No local changes to save
    210698b97c3550b444ef2165f7752604ef7bdb03 refs/heads/main
    3b28bbcbe7b7c9488cc66317125a27e41d3b7e77 refs/tags/t
    files
    210698b97c3550b444ef2165f7752604ef7bdb03 refs/heads/main
    3b28bbcbe7b7c9488cc66317125a27e41d3b7e77 refs/tags/t
    210698b HEAD@{0}: commit (initial): one
    210698b97c3550b444ef2165f7752604ef7bdb03 commit	refs/heads/main
    3b28bbcbe7b7c9488cc66317125a27e41d3b7e77 tag	refs/tags/t
    fatal: ambiguous argument 'g': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    error: repository already uses 'reftable' format
    $ git -c reftable.blockSize=256 pack-refs --all; git update-ref --stdin <<
    > create refs/heads/a1 HEAD
    > create refs/heads/a2 HEAD
    > symref-create refs/heads/s refs/heads/a1
    > verify refs/heads/main HEAD
    $ git for-each-ref; git update-ref -d refs/heads/a1; git symbolic-ref refs/heads/s; git for-each-ref; git worktree add -q ../wt -b wt; git -C ../wt rev-parse --symbolic-full-name HEAD; git worktree remove ../wt; git clone -q . c; git -C c branch -a; git -C c rev-parse --show-ref-format
    210698b97c3550b444ef2165f7752604ef7bdb03 commit	refs/heads/a1
    210698b97c3550b444ef2165f7752604ef7bdb03 commit	refs/heads/a2
    210698b97c3550b444ef2165f7752604ef7bdb03 commit	refs/heads/main
    210698b97c3550b444ef2165f7752604ef7bdb03 commit	refs/heads/s
    3b28bbcbe7b7c9488cc66317125a27e41d3b7e77 tag	refs/tags/t
    refs/heads/a1
    210698b97c3550b444ef2165f7752604ef7bdb03 commit	refs/heads/a2
    210698b97c3550b444ef2165f7752604ef7bdb03 commit	refs/heads/main
    3b28bbcbe7b7c9488cc66317125a27e41d3b7e77 tag	refs/tags/t
    refs/heads/wt
    * main
      remotes/origin/HEAD -> origin/main
      remotes/origin/a2
      remotes/origin/main
      remotes/origin/wt
    reftable
