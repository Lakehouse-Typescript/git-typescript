# What the index remembers

<!-- only: disk memory -->

    $ git init -q -b main; mkdir -p d/e; echo 1 > a; echo 2 > d/b; echo 3 > d/e/c; echo '*.o' > .gitignore; git add .; git commit -qm one; git update-index --untracked-cache --force-untracked-cache; echo n > new; echo n > d/new; echo n > d/x.o; mkdir u; echo u > u/u; git status -s; git status -s; git status -s -uall; echo m > d/more; git status -s; rm u/u; git status -s; git status -s --ignored; echo new > d/.gitignore; git status -s; git config set core.untrackedCache true; git status -s; git update-index --test-untracked-cache > /dev/null; git add d/more; git status -s; git rm -q --cached d/more; git status -s; git config set core.untrackedCache false; git status -s; git update-index --untracked-cache; git update-index --no-untracked-cache
    ?? d/new
    ?? new
    ?? u/
    ?? d/new
    ?? new
    ?? u/
    ?? d/new
    ?? new
    ?? u/u
    ?? d/more
    ?? d/new
    ?? new
    ?? u/
    ?? d/more
    ?? d/new
    ?? new
    ?? d/more
    ?? d/new
    ?? new
    !! d/x.o
    ?? d/.gitignore
    ?? d/more
    ?? new
    ?? d/.gitignore
    ?? d/more
    ?? new
    A  d/more
    ?? d/.gitignore
    ?? new
    ?? d/.gitignore
    ?? d/more
    ?? new
    ?? d/.gitignore
    ?? d/more
    ?? new
    Testing mtime in '/w' ...... OK
    warning: core.untrackedCache is set to false; remove or change it, if you really want to enable the untracked cache

    $ git update-index --split-index; echo 9 > a; git add a; git ls-files -s; ls .git | grep sharedindex | wc; git commit -qm nine; git config set core.splitIndex true; git config set splitIndex.maxPercentChange 0; echo 8 > a; git add a; git status -s; git config set splitIndex.maxPercentChange 100; echo 7 > a; git add a; rm d/b; git rm -q d/b; git status -s; git ls-files -s; git read-tree HEAD; git status -s; git update-index --no-split-index; git ls-files
    100644 5761abcfdf0c26a75374c945dfe366eaeee04285 0	.gitignore
    100644 ec635144f60048986bc560c5576355344005e6e7 0	a
    100644 0cfbf08886fca9a91cb753ec8734c84fcbe52c9f 0	d/b
    100644 00750edc07d6415dcc07ae0351e9397b0222b7ba 0	d/e/c
    1
    M  a
    ?? d/.gitignore
    ?? d/more
    ?? new
    M  a
    D  d/b
    ?? d/.gitignore
    ?? d/more
    ?? new
    100644 5761abcfdf0c26a75374c945dfe366eaeee04285 0	.gitignore
    100644 7f8f011eb73d6043d2e6db9d2c101195ae2801f2 0	a
    100644 00750edc07d6415dcc07ae0351e9397b0222b7ba 0	d/e/c
     M a
     D d/b
    ?? d/.gitignore
    ?? d/more
    ?? new
    .gitignore
    a
    d/b
    d/e/c
    warning: core.splitIndex is set to true; remove or change it, if you really want to disable split index

    $ git config set index.version 4; git reset -q --hard; git update-index --index-version 4; git update-index --show-index-version; git ls-files -s; git config set index.threads 2; git config set index.recordEndOfIndexEntries true; git config set index.recordOffsetTable true; echo 6 > a; git add a; git status -s; git config set index.skipHash true; echo 5 > a; git add a; git fsck | sort; git config unset index.skipHash; git config set feature.manyFiles true; git status -s; git config unset feature.manyFiles
    4
    100644 5761abcfdf0c26a75374c945dfe366eaeee04285 0	.gitignore
    100644 ec635144f60048986bc560c5576355344005e6e7 0	a
    100644 0cfbf08886fca9a91cb753ec8734c84fcbe52c9f 0	d/b
    100644 00750edc07d6415dcc07ae0351e9397b0222b7ba 0	d/e/c
    M  a
    ?? d/.gitignore
    ?? d/more
    ?? new
    dangling blob 1e8b314962144c26d5e0e50fd29d2ca327864913
    dangling blob 28ce6a8b26aa170e1de65536fe8abe1832bd3242
    dangling blob 45a4fb75db864000d01701c0f7a51864bd4daabf
    dangling blob 7f8f011eb73d6043d2e6db9d2c101195ae2801f2
    M  a
    ?? d/.gitignore
    ?? d/more
    ?? new

    $ git reset -q --hard; git sparse-checkout set --cone --sparse-index d; git ls-files --sparse -s; git ls-files; mkdir f; echo f > f/f; git add f/f; git add --sparse f/f; git commit -qm f; git sparse-checkout reapply; git ls-files --sparse; git status -sb; git checkout -q HEAD~1; git ls-files --sparse; git checkout -q main; git diff HEAD~1 --stat; git reset -q HEAD~1; git status -s; git reset -q --hard HEAD@{1}; git merge -q HEAD~1; git grep -c f; git grep --cached -c f; git sparse-checkout list; git sparse-checkout add f; ls; git sparse-checkout disable; ls
    100644 5761abcfdf0c26a75374c945dfe366eaeee04285 0	.gitignore
    100644 ec635144f60048986bc560c5576355344005e6e7 0	a
    100644 0cfbf08886fca9a91cb753ec8734c84fcbe52c9f 0	d/b
    100644 00750edc07d6415dcc07ae0351e9397b0222b7ba 0	d/e/c
    .gitignore
    a
    d/b
    d/e/c
    .gitignore
    a
    d/b
    d/e/c
    f/f
    ## main
    ?? d/.gitignore
    ?? d/more
    ?? new
    .gitignore
    a
    d/b
    d/e/c
     f/f | 1 +
     1 file changed, 1 insertion(+)
    ?? d/.gitignore
    ?? d/more
    ?? new
    f/f:1
    d
    .git
    .gitignore
    a
    d
    f
    new
    u
    .git
    .gitignore
    a
    d
    f
    new
    u
    The following paths and/or pathspecs matched paths that exist
    outside of your sparse-checkout definition, so will not be
    updated in the index:
    f/f
    hint: If you intend to update such entries, try one of the following:
    hint: * Use the --sparse option.
    hint: * Disable or modify the sparsity rules.
    hint: Disable this message with "git config set --global advice.updateSparsePath false"

A repository that was moved starts to remember anew where the configuration asks for it.

    $ git init -q -b main there; cd there; echo n > n; git update-index --untracked-cache; git status -s; cd ..; mv there here; cd here; git status -s; git config set core.untrackedCache true; git status -s; git config unset core.untrackedCache; git status -s
    ?? n
    ?? n
    ?? n
    ?? n
    warning: untracked cache is disabled on this system or location
