# Storage

<!-- only: disk -->

    $ git init -q -b main w && cd w && seq 300 > n && git add . && git commit -qm one && seq 2 300 > n && git commit -qam two && seq 1 301 > n && git commit -qam three && git tag -a -m t v1 && mkdir d && echo x > d/x && git add . && git commit -qm four

## Packing

    $ git count-objects; git count-objects -v; git repack; git count-objects -v | grep -v size-pack; git repack -a -d -q; ls .git/objects; git count-objects -vH | grep -v size-pack; git prune-packed -n
    14 objects, 56 kilobytes
    count: 14
    size: 56
    in-pack: 0
    packs: 0
    size-pack: 0
    prune-packable: 0
    garbage: 0
    size-garbage: 0
    count: 14
    size: 56
    in-pack: 14
    packs: 1
    prune-packable: 14
    garbage: 0
    size-garbage: 0
    info
    pack
    count: 0
    size: 0 bytes
    in-pack: 14
    packs: 1
    prune-packable: 0
    garbage: 0
    size-garbage: 0 bytes
    $ git gc; git gc --auto; git verify-pack -v .git/objects/pack/*.idx | wc; git verify-pack -s .git/objects/pack/*.pack; git show-index < .git/objects/pack/nothing
    17
    non delta: 12 objects
    chain length = 1: 2 objects
    .git/objects/pack/nothing: no such file
    [1]
    $ git rev-list --objects HEAD | git pack-objects --stdout > ../all.pack; git rev-list --objects HEAD | git pack-objects -q ../p | wc; git index-pack -o ../all.idx ../all.pack | wc; git verify-pack ../all.pack; git show-index < ../all.idx | wc
    1
    1
    13
    $ git init -q ../u && cd ../u && git unpack-objects < ../all.pack; git count-objects; git fsck; git unpack-objects -n < ../all.pack; git index-pack --stdin --fix-thin < ../all.pack | wc; git unpack-objects < ../all.idx; cd ../w
    13 objects, 52 kilobytes
    dangling commit c104668be6d15d8ac55cf71e2400225fe1116e46
    1
    notice: No default references
    fatal: bad pack file
    $ git repack -a -d -f --depth=5 --window=20; git repack -A -d; git repack --geometric=2 -d; git repack -a -d --write-bitmap-index; ls .git/objects/pack | wc; git rev-list --count --objects --use-bitmap-index HEAD
    Nothing new to pack.
    4
    13
    $ git multi-pack-index write; git multi-pack-index verify; git multi-pack-index write --bitmap; git multi-pack-index expire; git multi-pack-index repack; git pack-redundant --all --i-still-use-this; git pack-refs --all --prune; git pack-objects --all --stdout --revs < .git/nothing | wc
    0
    .git/nothing: no such file

## Checking

    $ git fsck; git fsck --full --strict --verbose 2>&1 | sort; echo lost | git hash-object -w --stdin; git fsck --unreachable; git fsck --lost-found; ls .git/lost-found/other; git fsck --connectivity-only --dangling; git prune -n; git prune -v; git fsck
    Checking 4652cbfb4102f40b554a50dc5593a056749a26e1
    Checking 587be6b4c3f93f93c489c0111bba5596147a26cb
    Checking 768ca36123e0041c310d7c521c015d963799432c
    Checking 8256068a7c531d9426f17127b2ba0c12d80fc1d8
    Checking 8918abea58f5d073090a470c241ee4ac1d1c1eef
    Checking HEAD
    Checking ab69b4abf3bb84d4e268bd42d84e4a9a5e242bd3
    Checking blob 4652cbfb4102f40b554a50dc5593a056749a26e1
    Checking blob 587be6b4c3f93f93c489c0111bba5596147a26cb
    Checking blob 8256068a7c531d9426f17127b2ba0c12d80fc1d8
    Checking blob e9f1816de795d8e46914856d53c0f1de4291ce89
    Checking c104668be6d15d8ac55cf71e2400225fe1116e46
    Checking c4687f78114c2d18c6424c5e76d48f80467e7ca2
    Checking cache tree of .git/index
    Checking cache tree of .git/index
    Checking commit 8918abea58f5d073090a470c241ee4ac1d1c1eef
    Checking commit c104668be6d15d8ac55cf71e2400225fe1116e46
    Checking commit d0822288d250923d421b5b8fcb0e4aedce256456
    Checking commit e628f8952203cfc79639b73dc1e08de89a2e2a5f
    Checking connectivity (32 objects)
    Checking d0822288d250923d421b5b8fcb0e4aedce256456
    Checking d1cde9732a52241b753e426f686b8c403e7e22cc
    Checking e60a4c77bf174c0ce9877d1eb37aed0ceb1f2596
    Checking e628f8952203cfc79639b73dc1e08de89a2e2a5f
    Checking e723a339990ca629117d4dd9eb8168225cbac181
    Checking e9f1816de795d8e46914856d53c0f1de4291ce89
    Checking object directory
    Checking packed-refs file .git/packed-refs
    Checking ref database
    Checking references consistency
    Checking tag c4687f78114c2d18c6424c5e76d48f80467e7ca2
    Checking tree 768ca36123e0041c310d7c521c015d963799432c
    Checking tree ab69b4abf3bb84d4e268bd42d84e4a9a5e242bd3
    Checking tree d1cde9732a52241b753e426f686b8c403e7e22cc
    Checking tree e60a4c77bf174c0ce9877d1eb37aed0ceb1f2596
    Checking tree e723a339990ca629117d4dd9eb8168225cbac181
    a50bcb6003fee24cd0dcb7d7da23c9150cd95457
    unreachable blob a50bcb6003fee24cd0dcb7d7da23c9150cd95457
    dangling blob a50bcb6003fee24cd0dcb7d7da23c9150cd95457
    a50bcb6003fee24cd0dcb7d7da23c9150cd95457
    dangling blob a50bcb6003fee24cd0dcb7d7da23c9150cd95457
    a50bcb6003fee24cd0dcb7d7da23c9150cd95457 blob
    a50bcb6003fee24cd0dcb7d7da23c9150cd95457 blob
    $ git commit -q --allow-empty -m gone && X=$(git rev-parse HEAD) && git reset -q --hard HEAD~1 && git fsck; git fsck --no-reflogs; git reflog expire --expire=now --all; git fsck --no-reflogs --root --tags | sort; git gc -q --prune=now; git cat-file -t $X
    dangling commit 23974ffba0a114cddffff30119936727bc788a9f
    dangling commit 23974ffba0a114cddffff30119936727bc788a9f
    root e628f8952203cfc79639b73dc1e08de89a2e2a5f
    tagged commit d0822288d250923d421b5b8fcb0e4aedce256456 (v1) in c4687f78114c2d18c6424c5e76d48f80467e7ca2
    fatal: git cat-file: could not get object info
    [128]
    $ B=$(echo break | git hash-object -w --stdin) && echo $B; chmod -x .git/objects/6e; git update-index --add --cacheinfo 100644,1234567890123456789012345678901234567890,m; git write-tree; git write-tree --missing-ok; git fsck | sort; git reset -q --hard
    bf3fdcd662451d8741d4264bc347cbe13c61d883
    3f96af793a5fdc452c078020d2050a8e5237d1e4
    dangling blob bf3fdcd662451d8741d4264bc347cbe13c61d883
    missing blob 1234567890123456789012345678901234567890
    chmod: ENOENT
    error: invalid object 100644 1234567890123456789012345678901234567890 for 'm'
    fatal: git-write-tree: error building trees
    $ printf 'tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904\nauthor x <x> 1 +0000\n\nbad' | git hash-object -w --stdin -t commit --literally; git fsck | sort; git fsck --strict | sort; git -c fsck.missingCommitter=ignore fsck | sort
    247da73ec51d696b279bcba3b98fcb8e30134e8a
    dangling blob bf3fdcd662451d8741d4264bc347cbe13c61d883
    dangling commit 247da73ec51d696b279bcba3b98fcb8e30134e8a
    dangling tree 3f96af793a5fdc452c078020d2050a8e5237d1e4
    dangling blob bf3fdcd662451d8741d4264bc347cbe13c61d883
    dangling commit 247da73ec51d696b279bcba3b98fcb8e30134e8a
    dangling tree 3f96af793a5fdc452c078020d2050a8e5237d1e4
    dangling blob bf3fdcd662451d8741d4264bc347cbe13c61d883
    dangling commit 247da73ec51d696b279bcba3b98fcb8e30134e8a
    dangling tree 3f96af793a5fdc452c078020d2050a8e5237d1e4
    error in commit 247da73ec51d696b279bcba3b98fcb8e30134e8a: missingCommitter: invalid format - expected 'committer' line
    error in commit 247da73ec51d696b279bcba3b98fcb8e30134e8a: missingCommitter: invalid format - expected 'committer' line

## Commit graphs

    $ git commit-graph write --reachable; git commit-graph verify; git commit-graph write --reachable --split --changed-paths --no-progress; ls .git/objects/info; git log --oneline -- d; git commit-graph write --stdin-commits < .git/HEAD
    commit-graph
    packs
    c104668 four
    error: unexpected non-hex object ID: ref: refs/heads/main
    [1]
    $ git maintenance run; git maintenance run --task=commit-graph --task=loose-objects --task=incremental-repack; git maintenance run --task=nothing; git maintenance run --auto --quiet; git maintenance is-needed; git maintenance register --config-file=../mc; git maintenance unregister --config-file=../mc; git maintenance unregister --config-file=../mc
    error: 'nothing' is not a valid task
    fatal: repository '/w/w' is not registered
    [128]
    $ git repo structure | grep -v " B  "| grep -v KiB; git repo info layout.bare object.format references.format; git update-server-info; cat .git/info/refs; cat .git/objects/info/packs | wc; git backfill
    | Repository structure      | Value    |
    | ------------------------- | -------- |
    | * References              |          |
    |   * Count                 |    2     |
    |     * Branches            |    1     |
    |     * Tags                |    1     |
    |     * Remotes             |    0     |
    |     * Others              |    0     |
    |                           |          |
    | * Reachable objects       |          |
    |   * Count                 |   14     |
    |     * Commits             |    4     |
    |     * Trees               |    5     |
    |     * Blobs               |    4     |
    |     * Tags                |    1     |
    |                           |          |
    | * Largest objects         |          |
    |   * Commits               |          |
    |     * Maximum parents [2] |    1     |
    |   * Trees                 |          |
    |     * Maximum entries [4] |    2     |
    |   * Blobs                 |          |
    |   * Tags                  |          |

    [1] d0822288d250923d421b5b8fcb0e4aedce256456
    [2] c104668be6d15d8ac55cf71e2400225fe1116e46
    [3] e723a339990ca629117d4dd9eb8168225cbac181
    [4] e723a339990ca629117d4dd9eb8168225cbac181
    [5] 8256068a7c531d9426f17127b2ba0c12d80fc1d8
    [6] c4687f78114c2d18c6424c5e76d48f80467e7ca2
    layout.bare=false
    object.format=sha1
    c104668be6d15d8ac55cf71e2400225fe1116e46	refs/heads/main
    c4687f78114c2d18c6424c5e76d48f80467e7ca2	refs/tags/v1
    d0822288d250923d421b5b8fcb0e4aedce256456	refs/tags/v1^{}
    3
    error: key 'references.format' not found
