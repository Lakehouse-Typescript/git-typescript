# Bitmaps, islands and large repositories

<!-- only: disk memory -->

    $ git init -q -b main && echo 0 > a; git add a; git commit -qm 0; git tag -a -m t t0; echo 1 > a; git commit -qam 1; echo 2 > a; git commit -qam 2; git branch x/1 HEAD~1; git branch x/2 HEAD~2; git switch -q -c side HEAD~2; echo s > s; git add s; git commit -qm s; echo t >> s; git commit -qam t; git switch -q main; git merge -q -m m side

    $ git config set bitmapPseudoMerge.x.pattern 'refs/heads/x/(.*)'; git config set bitmapPseudoMerge.x.threshold now; git config set bitmapPseudoMerge.x.stableThreshold never; git config set repack.writeBitmaps true; git repack -adq; git rev-list --count --all --use-bitmap-index; git rev-list --objects --use-bitmap-index --count HEAD ^x/1; git rev-list --test-bitmap HEAD 2>&1 | grep -v Located; git rev-list --objects --all --use-bitmap-index --filter=blob:none | wc; git rev-list --objects --all --use-bitmap-index --filter=object:type=tag; git rev-list --use-bitmap-index --unpacked --count HEAD
    6
    11
    Bitmap v1 test (6 entries loaded, 6 total)
    Found bitmap for '03f8156209da35bff84dae57356d859daa3274ec'. 64 bits / 714ed4fb checksum
    Verifying bitmap entries:   5% (1/17)\rVerifying bitmap entries:  11% (2/17)\rVerifying bitmap entries:  17% (3/17)\rVerifying bitmap entries:  23% (4/17)\rVerifying bitmap entries:  29% (5/17)\rVerifying bitmap entries:  35% (6/17)\rVerifying bitmap entries:  41% (7/17)\rVerifying bitmap entries:  47% (8/17)\rVerifying bitmap entries:  52% (9/17)\rVerifying bitmap entries:  58% (10/17)\rVerifying bitmap entries:  64% (11/17)\rVerifying bitmap entries:  70% (12/17)\rVerifying bitmap entries:  76% (13/17)\rVerifying bitmap entries:  82% (14/17)\rVerifying bitmap entries:  88% (15/17)\rVerifying bitmap entries:  94% (16/17)\rVerifying bitmap entries: 100% (17/17)\rVerifying bitmap entries: 100% (17/17), done.
    OK!
    13
    03f8156209da35bff84dae57356d859daa3274ec
    5ab53460ad8c4c3c574feecd5a113e684d169ea8
    ebe0e2fcfbecdcae3dcad1d7a4593bb2d4070419
    374f68826d67a12519c541b3e01d320a4604b7e1
    331f9eb8450e11c82a58afbb3dc930422bb7a73e
    0

    $ git config set pack.writeBitmapLookupTable true; git config set pack.writeBitmapHashCache true; git repack -adq --write-midx --write-bitmap-index; git multi-pack-index verify; git rev-list --objects --count --use-bitmap-index main; git rev-list --objects --count --use-bitmap-index side ^main~1; echo 5 > b; git add b; git commit -qm 5; git repack -dq --geometric=2 --write-midx --write-bitmap-index; git rev-list --count --use-bitmap-index main; git pack-objects --all --stdout --use-bitmap-index -q < /dev/null > p.pack; git index-pack p.pack > /dev/null; git show-index < p.idx | wc
    17
    6
    7
    21

    $ git config set pack.island 'refs/heads/(x)/'; git config set --append pack.island 'refs/heads/(m|s)'; git repack -adfiq; git fsck; git config set pack.islandCore m; git repack -adfiq; git config set pack.preferBitmapTips refs/heads/x; git config set pack.allowPackReuse multi; git repack -adbq; git clone -q --bare file://$PWD c; git -C c rev-list --objects --count --all
    21

    $ git commit-graph write --reachable --changed-paths --split; echo 6 > f; git add f; git commit -qm 6; git commit-graph write --reachable --changed-paths --split=no-merge; git commit-graph verify; git log --format=%s -- a; git log --format=%s -- f; git log --format=%s -- s; git -c core.commitGraph=false log --format=%s -- s; git config set commitGraph.maxNewFilters 1; echo 7 > f; git commit -qam 7; git commit-graph write --reachable --split=replace --max-new-filters=2; git log --format=%s -- f; git -c commitGraph.readChangedPaths=false log --format=%s -- f; git merge-base x/2 side; git rev-list --count main..side
    2
    1
    0
    6
    t
    s
    t
    s
    7
    6
    7
    6
    374f68826d67a12519c541b3e01d320a4604b7e1
    0
