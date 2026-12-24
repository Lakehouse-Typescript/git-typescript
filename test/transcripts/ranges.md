# Which commits belong to a range

A merge between two excluded parents, found from two sides at different times.

    $ git init -q -b main one; cd one; echo 1 > a; echo 1 > b; git add .; GIT_COMMITTER_DATE='@1700000030 +0000' git commit -qm first; echo 2 > b; GIT_COMMITTER_DATE='@1700000035 +0000' git commit -qam other; git tag old; echo 2 > a; GIT_COMMITTER_DATE='@1700000040 +0000' git commit -qam changed
    $ git switch -q -c top old~1; git merge -q --no-commit -s ours main; GIT_COMMITTER_DATE='@1700000050 +0000' git commit -qm kept; git switch -q -c side main; git merge -q --no-commit -s ours top; GIT_COMMITTER_DATE='@1700000080 +0000' git commit -qm back
    Automatic merge went well; stopped before committing as requested
    Automatic merge went well; stopped before committing as requested
    $ git switch -q main; echo 3 > b; GIT_COMMITTER_DATE='@1700000065 +0000' git commit -qam more; echo 4 > b; GIT_COMMITTER_DATE='@1700000090 +0000' git commit -qam last; git log --graph --all --format='%s %ct'
    * last 1700000090
    * more 1700000065
    | * back 1700000080
    |/| 
    | *   kept 1700000050
    | |\  
    | |/  
    |/|   
    * | changed 1700000040
    * | other 1700000035
    |/  
    * first 1700000030
    $ git log --format=%s side old ^main -- a; git log --format=%s side ^main -- a; git log --format='%s %p' --parents --all ^main -- a
    back
    kept
    back
    back 93330d4 2dbec92
    kept 7eb7969 93330d4

An excluded commit that was already known as the parent of another one.

    $ cd ..; git init -q -b main two; cd two; echo 1 > f; git add f; GIT_COMMITTER_DATE='@1700000010 +0000' git commit -qm root; git switch -q -c a; echo a > a; git add a; GIT_COMMITTER_DATE='@1700000020 +0000' git commit -qm a; git switch -q main; GIT_COMMITTER_DATE='@1700000030 +0000' git merge -q --no-ff -m b a; echo 2 > f; GIT_COMMITTER_DATE='@1700000040 +0000' git commit -qam c; git tag c
    $ git switch -q a; git merge -q --no-commit -s ours main; GIT_COMMITTER_DATE='@1700000050 +0000' git commit -qm merged; git switch -q main; echo d > d; git add d; GIT_COMMITTER_DATE='@1700000060 +0000' git commit -qm d; git switch -q a; echo 3 > f; GIT_COMMITTER_DATE='@1700000070 +0000' git commit -qam tip; git log --graph --all --format='%s %ct'
    * tip 1700000070
    *   merged 1700000050
    |\  
    | | * d 1700000060
    | |/  
    | * c 1700000040
    | *   b 1700000030
    | |\  
    | |/  
    |/|   
    * | a 1700000020
    |/  
    * root 1700000010
    Automatic merge went well; stopped before committing as requested
    $ git log --full-history --format=%s a ^main ^c~1 -- f; git log --full-history --format=%s a ^c~1 ^main -- f; git log --full-history --format=%s a ^main -- f
    tip
    merged
    tip
    merged
    tip

Patches since a commit that a merge has as a parent.

    $ cd ..; git init -q -b main three; cd three; echo 1 > f; git add f; git commit -qm base; git tag base; git switch -q -c work; echo 2 > f; git commit -qam changed; git switch -q main; git merge -q --no-ff -s ours -m 'not taken' work; git log --format=%s base.. -- f; git format-patch --stdout base.. -- f; git format-patch --stdout base -- f | grep Subject
    Subject: [PATCH] changed

Where an object came and went, also on the sides that were not taken.

    $ git log --format=%s --find-object=work:f -- f; git log --format=%s -- f; git log --format=%s --find-object=base:f -- f
    changed
    base
    changed
    base

The ref a branch was started from.

    $ cd ../one; git for-each-ref --format='%(refname:short) %(is-base:main)%(is-base:main~1)%(is-base:old)%(is-base:top)' ; git merge-base --fork-point nowhere nothing; git merge-base --fork-point nowhere main; git merge-base --fork-point main side | git name-rev --annotate-stdin --name-only
    main (main)(main~1)
    side 
    top (top)
    old (old)
    top^2
    fatal: Not a valid object name: 'nothing'
    fatal: No such ref: 'nowhere'
    $ git blame -s --reverse HEAD -- b; git blame -s --reverse HEAD~1 -- b; git blame --reverse --first-parent HEAD -- b
    ^ac85cef 1) 4
    ^cf92a52 1) 3
    fatal: --reverse and --first-parent together require specified latest commit
    [128]
    $ git tag stuff HEAD:b; git for-each-ref --format='%(refname:short) %(is-base:HEAD)'; git tag -d stuff
    main (HEAD)
    side 
    top 
    old 
    stuff 
    Deleted tag 'stuff' (was b8626c4)
