# Plumbing

    $ git init -q -b main && mkdir d && echo one > a && echo two > d/b

## Objects

    $ git hash-object a; git hash-object -w a d/b; echo x | git hash-object --stdin -t blob; echo bad | git hash-object --stdin -t commit; git hash-object missing
    5626abf0f72e58d7a153368ba57db4c673c0e171
    5626abf0f72e58d7a153368ba57db4c673c0e171
    f719efd430d52bcfc8566a43b2eb655688d38871
    587be6b4c3f93f93c489c0111bba5596147a26cb
    error: object fails fsck: missingTree: invalid format - expected 'tree' line
    fatal: refusing to create malformed object
    fatal: could not open 'missing' for reading: No such file or directory
    [128]
    $ A=$(git hash-object a) && git cat-file -t $A; git cat-file -s $A; git cat-file -p $A; git cat-file -e $A; git cat-file blob $A; git cat-file tree $A; git cat-file -p 1234567
    blob
    4
    one
    one
    fatal: git cat-file 5626abf0f72e58d7a153368ba57db4c673c0e171: bad file
    fatal: Not a valid object name 1234567
    [128]
    $ git update-index --add a d/b; git ls-files -s; git write-tree; git write-tree --prefix=d/
    100644 5626abf0f72e58d7a153368ba57db4c673c0e171 0	a
    100644 f719efd430d52bcfc8566a43b2eb655688d38871 0	d/b
    bdd05731c9774fdf24e800ad8e1f57a2f584a4d4
    7f69515298cbc4e3602e4628aa09916e537cbb2d
    $ T=$(git write-tree) && git ls-tree $T; git ls-tree -r $T; git ls-tree -r -l --abbrev=6 $T; git ls-tree -rt --name-only $T; git ls-tree -d $T; git ls-tree --format='%(objectsize:padded) %(path)' -r $T d/
    100644 blob 5626abf0f72e58d7a153368ba57db4c673c0e171	a
    040000 tree 7f69515298cbc4e3602e4628aa09916e537cbb2d	d
    100644 blob 5626abf0f72e58d7a153368ba57db4c673c0e171	a
    100644 blob f719efd430d52bcfc8566a43b2eb655688d38871	d/b
    100644 blob 5626ab       4	a
    100644 blob f719ef       4	d/b
    a
    d
    d/b
    040000 tree 7f69515298cbc4e3602e4628aa09916e537cbb2d	d
          4 d/b
    $ C=$(echo first | git commit-tree $T) && echo $C; D=$(git commit-tree -p $C -m second -m body $T) && git cat-file -p $D; git update-ref HEAD $D; git log --format='%h %s'
    9897b6b9dc4d37108291588ea248869a59cce750
    tree bdd05731c9774fdf24e800ad8e1f57a2f584a4d4
    parent 9897b6b9dc4d37108291588ea248869a59cce750
    author Ada <ada@example.com> 1700001620 +0100
    committer Grace <grace@example.com> 1700001620 +0100

    second

    body
    3b9750f second
    9897b6b first
    $ git ls-tree $T | git mktree; printf '100644 blob 1234567890123456789012345678901234567890\tx\n' | git mktree; printf '100644 blob 1234567890123456789012345678901234567890\tx\n' | git mktree --missing
    bdd05731c9774fdf24e800ad8e1f57a2f584a4d4
    4fe9264808926732e68bd6e7159fffe02b0c0597
    fatal: entry 'x' object 1234567890123456789012345678901234567890 is unavailable
    $ git mktag <<
    > object b9d5d0dd0ad6a3e4d1d5de3be2d1ae9ea0f5bd6b
    > type commit
    error: tag input does not pass fsck: missingTagEntry: invalid format - expected 'tag' line
    fatal: tag on stdin did not pass our strict fsck check
    [128]
    $ printf 'HEAD\nHEAD:a\nHEAD:nope\n:0:a\n' | git cat-file --batch-check; printf 'HEAD:a\nHEAD:d/b\n' | git cat-file --batch='%(objecttype) %(objectsize) %(rest)'; echo 'info HEAD' | git cat-file --batch-command; git cat-file --batch-all-objects --batch-check='%(objecttype)' | sort
    3b9750ffa327419156b190b01b912d5461d3eda0 commit 207
    5626abf0f72e58d7a153368ba57db4c673c0e171 blob 4
    HEAD:nope missing
    5626abf0f72e58d7a153368ba57db4c673c0e171 blob 4
    blob 4 
    one

    blob 4 
    two

    3b9750ffa327419156b190b01b912d5461d3eda0 commit 207
    blob
    blob
    commit
    commit
    tree
    tree
    tree
    $ git unpack-file $A | wc; git cat-file --textconv HEAD:a; git cat-file --filters --path=x HEAD:a
    1
    one
    one

## Index

    $ git read-tree HEAD; git update-index --refresh; git update-index --really-refresh -q; echo more >> a; git update-index --refresh; git diff-files --name-only
    a: needs update
    a
    $ git update-index --cacheinfo 100755,$A,script; git update-index --chmod=-x script; git ls-files -s script; git update-index --force-remove script; git ls-files
    a
    d/b
    error: script: cannot add to the index - missing --add option?
    fatal: git update-index: --cacheinfo cannot add script
    error: script: does not exist and --remove not passed
    fatal: Unable to process path script
    $ git update-index --assume-unchanged a; git ls-files -v; git diff --stat; git update-index --no-assume-unchanged a; git update-index --skip-worktree d/b; git ls-files -t; git update-index --no-skip-worktree d/b
    h a
    H d/b
    H a
    S d/b
    $ printf '100644 %s\tfrom stdin\n' $A | git update-index --index-info; git ls-files; git update-index new; git update-index --add --remove a d/b "from stdin" gone; git ls-files --debug | wc
    a
    d/b
    from stdin
    12
    error: new: does not exist and --remove not passed
    fatal: Unable to process path new
    $ git read-tree --prefix=copy/ HEAD; git ls-files; git checkout-index copy/a; ls copy; git checkout-index -f --prefix=out/ -a; ls out; git checkout-index a; git checkout-index --temp a | wc; rm .merge_file*
    a
    copy/a
    copy/d/b
    d/b
    a
    a
    copy
    d
    1
    $ git read-tree -m HEAD HEAD~1; git read-tree --empty; git ls-files; git read-tree -m -u HEAD; git status -s; git read-tree nowhere; git ls-files --eol; git ls-files --format='%(objectname:short) %(path)'
    D  a
    D  d/b
    ?? a
    ?? copy/
    ?? d/
    ?? out/
    error: Untracked working tree file 'a' would be overwritten by merge.
    fatal: Not a valid object name nowhere
    $ git update-index --index-version 4; git update-index --show-index-version; git update-index --untracked-cache; git ls-files -o; git update-index --index-version 2; git update-index --split-index; git ls-files; git update-index --no-split-index
    4
    a
    copy/a
    d/b
    out/a
    out/copy/a
    out/copy/d/b
    out/d/b

## Names

    $ git rev-parse HEAD HEAD~1 HEAD^{tree} HEAD:d :a 'HEAD^{/first}' ':/first' HEAD~2; git rev-parse --short=5 HEAD; git rev-parse HEAD^!; git rev-parse HEAD~1..HEAD; git rev-parse --not HEAD
    3b9750ffa327419156b190b01b912d5461d3eda0
    9897b6b9dc4d37108291588ea248869a59cce750
    bdd05731c9774fdf24e800ad8e1f57a2f584a4d4
    7f69515298cbc4e3602e4628aa09916e537cbb2d
    :a
    3b975
    3b9750ffa327419156b190b01b912d5461d3eda0
    ^9897b6b9dc4d37108291588ea248869a59cce750
    3b9750ffa327419156b190b01b912d5461d3eda0
    ^9897b6b9dc4d37108291588ea248869a59cce750
    ^3b9750ffa327419156b190b01b912d5461d3eda0
    fatal: path 'a' exists on disk, but not in the index
    $ git rev-parse --show-toplevel --git-dir --is-inside-work-tree --is-bare-repository --show-object-format; cd d && git rev-parse --show-prefix --show-cdup --git-common-dir --git-path objects --absolute-git-dir --path-format=relative --git-dir; cd ..
    /w
    .git
    true
    false
    sha1
    d/
    ../
    ../.git
    ../.git/objects
    /w/.git
    ../.git
    $ git rev-parse --sq-quote "it's" b; git rev-parse --all --branches --tags --glob=refs/heads/m*; git rev-parse --verify HEAD^2; git rev-parse --disambiguate=5626; git rev-parse --revs-only HEAD -p x; git rev-parse --no-revs --flags -p HEAD; git rev-parse --default main
     'it'\''s' 'b'
    3b9750ffa327419156b190b01b912d5461d3eda0
    3b9750ffa327419156b190b01b912d5461d3eda0
    3b9750ffa327419156b190b01b912d5461d3eda0
    5626abf0f72e58d7a153368ba57db4c673c0e171
    3b9750ffa327419156b190b01b912d5461d3eda0
    -p
    3b9750ffa327419156b190b01b912d5461d3eda0
    fatal: Needed a single revision
    $ git rev-parse --parseopt -- -x --name=v rest <<
    > prog [options] <file>
    fatal: premature end of input
    [128]
    $ git name-rev HEAD~1; git name-rev --all --name-only | sort; git rev-parse HEAD~1 | git name-rev --annotate-stdin; git name-rev --tags HEAD; git var GIT_AUTHOR_IDENT; git var GIT_DEFAULT_BRANCH; git var NOTHING
    HEAD~1 main~1
    main
    main~1
    9897b6b9dc4d37108291588ea248869a59cce750 (main~1)
    HEAD undefined
    Ada <ada@example.com> 1700006420 +0100
    master
    usage: git var [-z] -l
       or: git var [-z] <variable>...

        -l                    list all variables
        -z                    terminate entries with NUL
    [129]

## Text

    $ printf 'a  \n\n\n\nb\n# c\n\n' | git stripspace; printf 'a\n# c\n' | git stripspace -s; echo x | git stripspace -c; seq 12 | git column --mode=column,dense --width=20; seq 12 | git column --mode=row --padding=3 --width=30
    a

    b
    # c
    a
    # x
    1 3 5 7 9  11
    2 4 6 8 10 12
    1    2    3    4    5    6
    7    8    9    10   11   12
    $ printf 'subject\n\nbody\n\nAcked-by: A\n' | git interpret-trailers --trailer 'Reviewed-by: B' --trailer 'acked-by=A' --if-exists=addIfDifferent; printf 'subject\n\nbody\n\nAcked-by: A\nBug: 1\n' | git interpret-trailers --parse; printf 's\n\nk: v\n  more\n' | git interpret-trailers --unfold --only-trailers
    subject

    body

    Acked-by: A
    Reviewed-by: B
    acked-by: A
    Acked-by: A
    Bug: 1
    k: v more
    $ git diff HEAD~1 HEAD | git patch-id; echo 3 > a; git diff | git patch-id --stable; git fmt-merge-msg < .git/FETCH_HEAD; printf '%s\t\tbranch x of there\n' $C | git fmt-merge-msg; printf '%s\t\tbranch x of there\n' $C | git fmt-merge-msg -m msg --into-name y
    msg
    .git/FETCH_HEAD: no such file
    $ printf '*.o\n!keep.o\n/build/\n' > .gitignore; git check-ignore x.o keep.o build/x build a; git check-ignore -v -n x.o keep.o a; printf 'x.o\na\n' | git check-ignore --stdin
    x.o
    build/x
    .gitignore:1:*.o	x.o
    .gitignore:2:!keep.o	keep.o
    ::	a
    x.o
    $ printf '*.c text eol=lf diff=cpp\nx/** -text\n[attr]mine a b=c\n*.m mine\n' > .gitattributes; git check-attr -a x.c x/y.c z.m; git check-attr text eol -- x.c x/y q; echo q.c | git check-attr --stdin diff; git check-attr --cached -a x.c
    x.c: diff: cpp
    x.c: text: set
    x.c: eol: lf
    x/y.c: diff: cpp
    x/y.c: text: unset
    x/y.c: eol: lf
    z.m: mine: set
    z.m: a: set
    z.m: b: c
    x.c: text: set
    x.c: eol: lf
    x/y: text: unset
    x/y: eol: unspecified
    q: text: unspecified
    q: eol: unspecified
    q.c: diff: cpp
    $ git url-parse -c host -c path https://me@example.com:80/a/b.git; git check-mailmap; git for-each-repo --config=nothing.here status; git version; git nonsense; git --exec-path=/x --exec-path
    /a/b.git
    git version VERSION
    /x
    fatal: no contacts specified
    git: 'nonsense' is not a git command. See 'git --help'.
