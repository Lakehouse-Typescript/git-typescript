# Only a part of the files

    $ git init -q -b main && mkdir a/deep b c && echo 1 > a/f && echo 1 > a/deep/g && echo 1 > b/f && echo 1 > c/f && echo 1 > top && git add . && git commit -qm one
    $ git sparse-checkout list; git sparse-checkout init --cone; ls; git sparse-checkout set a/deep b; ls; ls a; git sparse-checkout list; cat .git/info/sparse-checkout; git status; git sparse-checkout add c; ls; git ls-files -t
    .git
    top
    .git
    a
    b
    top
    deep
    f
    a/deep
    b
    /*
    !/*/
    /a/
    !/a/*/
    /a/deep/
    /b/
    On branch main
    You are in a sparse checkout with 80% of tracked files present.

    nothing to commit, working tree clean
    .git
    a
    b
    c
    top
    H a/deep/g
    H a/f
    H b/f
    H c/f
    H top
    fatal: this worktree is not sparse
    $ git sparse-checkout set b; echo 2 > b/f; mkdir c && echo 2 > c/f; git status -s; git add c/f; git add --sparse c/f; git status -s; git sparse-checkout reapply; git commit -qam two; git sparse-checkout reapply; ls; git sparse-checkout init --cone --sparse-index; git ls-files --sparse; git ls-files; git status
     M b/f
     M c/f
     M b/f
    M  c/f
    .git
    b
    top
    a/
    b/f
    c/
    top
    a/deep/g
    a/f
    b/f
    c/f
    top
    On branch main
    You are in a sparse checkout.

    nothing to commit, working tree clean
    The following paths and/or pathspecs matched paths that exist
    outside of your sparse-checkout definition, so will not be
    updated in the index:
    c/f
    hint: If you intend to update such entries, try one of the following:
    hint: * Use the --sparse option.
    hint: * Disable or modify the sparsity rules.
    hint: Disable this message with "git config set --global advice.updateSparsePath false"
    hint: The sparse index is expanding to a full index, a slow operation.
    hint: Your working directory likely has contents that are outside of
    hint: your sparse-checkout patterns. Use 'git sparse-checkout list' to
    hint: see your sparse-checkout definition and compare it to your working
    hint: directory contents. Cleaning up any merge conflicts or staged
    hint: changes before running 'git sparse-checkout clean' or 'git
    hint: sparse-checkout reapply' may assist in this cleanup.
    hint: Disable this message with "git config set --global advice.sparseIndexExpanded false"
    $ git sparse-checkout set --no-cone '/*' '!/c/' '*.md'; ls; git sparse-checkout list; printf 'c/f\nb/f\n' | git sparse-checkout check-rules; git sparse-checkout set --no-cone; ls; git rm c/f; git mv c/f c/g; git diff HEAD~1 --stat; git grep 2; git checkout HEAD~1 -- c/f; ls; git sparse-checkout disable; ls; git status -s; git sparse-checkout nonsense
    .git
    a
    b
    top
    /*
    !/c/
    *.md
    b/f
    .git
    top
     b/f | 2 +-
     c/f | 2 +-
     2 files changed, 2 insertions(+), 2 deletions(-)
    .git
    c
    top
    .git
    a
    b
    c
    top
    M  c/f
    hint: The sparse index is expanding to a full index, a slow operation.
    hint: Your working directory likely has contents that are outside of
    hint: your sparse-checkout patterns. Use 'git sparse-checkout list' to
    hint: see your sparse-checkout definition and compare it to your working
    hint: directory contents. Cleaning up any merge conflicts or staged
    hint: changes before running 'git sparse-checkout clean' or 'git
    hint: sparse-checkout reapply' may assist in this cleanup.
    hint: Disable this message with "git config set --global advice.sparseIndexExpanded false"
    The following paths and/or pathspecs matched paths that exist
    outside of your sparse-checkout definition, so will not be
    updated in the index:
    c/f
    hint: If you intend to update such entries, try one of the following:
    hint: * Use the --sparse option.
    hint: * Disable or modify the sparsity rules.
    hint: Disable this message with "git config set --global advice.updateSparsePath false"
    The following paths and/or pathspecs matched paths that exist
    outside of your sparse-checkout definition, so will not be
    updated in the index:
    c/f
    hint: If you intend to update such entries, try one of the following:
    hint: * Use the --sparse option.
    hint: * Disable or modify the sparsity rules.
    hint: Disable this message with "git config set --global advice.updateSparsePath false"
    error: unknown subcommand: `nonsense'
    usage: git sparse-checkout (init | list | set | add | reapply | disable | check-rules | clean) [<options>]
    [129]
    $ git sparse-checkout set ../x; git sparse-checkout set a/f; git -C b sparse-checkout set .; cat .git/info/sparse-checkout; git stash; git switch -c other; git merge main
    /*
    !/*/
    /b/
    Saved working directory and index state WIP on main: 5f32ea3 two
    Already up to date.
    fatal: could not normalize path ../x
    fatal: 'a/f' is not a directory; to treat it as a directory anyway, rerun with --skip-checks
    Switched to a new branch 'other'
