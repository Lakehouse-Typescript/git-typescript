# Streams of commits

    $ git init -q -b main && echo 1 > a && git add . && git commit -qm one && git tag light && mkdir d && printf 'x\ny\n' > 'd/with space' && chmod +x a && git add . && git commit -qm "two ü" && git tag -a -m "tag it" noted && git mv a b && git commit -qm three && git switch -q -c side HEAD~1 && git commit -q --allow-empty -m side && git switch -q main && git merge -q -m merged side
    $ git fast-export --all; git fast-export --no-data main~1..main; git fast-export -M --anonymize --all | wc; git fast-export --export-marks=marks main > /dev/null; sort marks; git commit -q --allow-empty -m five; git fast-export --import-marks=marks main; git fast-export --signed-tags=strip --tag-of-filtered-object=drop noted -- d
    blob
    mark :1
    data 2
    1

    reset refs/tags/light
    commit refs/tags/light
    mark :2
    author Ada <ada@example.com> 1700000180 +0100
    committer Grace <grace@example.com> 1700000180 +0100
    data 4
    one
    M 100644 :1 a

    blob
    mark :3
    data 4
    x
    y

    commit refs/tags/noted
    mark :4
    author Ada <ada@example.com> 1700000360 +0100
    committer Grace <grace@example.com> 1700000360 +0100
    data 7
    two ü
    from :2
    M 100755 :1 a
    M 100644 :3 "d/with space"

    commit refs/heads/main
    mark :5
    author Ada <ada@example.com> 1700000540 +0100
    committer Grace <grace@example.com> 1700000540 +0100
    data 6
    three
    from :4
    D a
    M 100755 :1 b

    commit refs/heads/side
    mark :6
    author Ada <ada@example.com> 1700000660 +0100
    committer Grace <grace@example.com> 1700000660 +0100
    data 5
    side
    from :4

    commit refs/heads/main
    mark :7
    author Ada <ada@example.com> 1700000780 +0100
    committer Grace <grace@example.com> 1700000780 +0100
    data 7
    merged
    from :5
    merge :6

    tag noted
    from :4
    tagger Grace <grace@example.com> 1700000420 +0100
    data 7
    tag it

    commit refs/heads/main
    mark :1
    author Ada <ada@example.com> 1700000660 +0100
    committer Grace <grace@example.com> 1700000660 +0100
    data 5
    side
    M 100755 d00491fd7e5bb6fa28c517a0bb32b8b506539d4d a
    M 100644 b77b4eb1d946f923f61785536da9ca5af6909f06 "d/with space"

    commit refs/heads/main
    mark :2
    author Ada <ada@example.com> 1700000780 +0100
    committer Grace <grace@example.com> 1700000780 +0100
    data 7
    merged
    from :1
    M 100755 d00491fd7e5bb6fa28c517a0bb32b8b506539d4d b
    M 100644 b77b4eb1d946f923f61785536da9ca5af6909f06 "d/with space"

    68
    :2 8bafc8c380aa76784552da4c72b6d6fe9233a8ba
    :4 fb6e8613e6c4fea6de4df334771dbcea6b14f42c
    :5 dc7ef38641178f820a53521e68c389e15c6db3e5
    :6 9996329c6d1b3546e3d40cefab45c03b4004580a
    :7 79fac99798a5180c2740083926534784e4fb397d
    commit refs/heads/main
    mark :8
    author Ada <ada@example.com> 1700001080 +0100
    committer Grace <grace@example.com> 1700001080 +0100
    data 5
    five
    from :7

    blob
    mark :1
    data 4
    x
    y

    reset refs/tags/noted
    commit refs/tags/noted
    mark :2
    author Ada <ada@example.com> 1700000360 +0100
    committer Grace <grace@example.com> 1700000360 +0100
    data 7
    two ü
    M 100644 :1 "d/with space"

    tag noted
    from :2
    tagger Grace <grace@example.com> 1700000420 +0100
    data 7
    tag it
    $ git fast-export --all > stream; git init -q -b main i && git -C i fast-import --quiet < stream; git -C i log --oneline --graph --all; git -C i fsck; git -C i rev-parse main; git rev-parse main
    * 6385b70 five
    *   79fac99 merged
    |\  
    | * 9996329 side
    * | dc7ef38 three
    |/  
    * fb6e861 two ü
    * 8bafc8c one
    6385b70183f243866cf98d5a5b951cd9c5bcc5de
    6385b70183f243866cf98d5a5b951cd9c5bcc5de
    $ git fast-import --export-marks=m2 --quiet <<
    > blob
    > mark :1
    > data 3
    > hi
    > commit refs/heads/imported
    > mark :2
    > author A <a@example.com> 1700000000 +0100
    > committer C <c@example.com> 1700000001 +0000
    > data 6
    > first
    > M 100644 :1 file
    > M 100755 inline dir/x
    > data 2
    > x
    > commit refs/heads/imported
    > committer C <c@example.com> now
    > data 7
    > second
    > from :2
    > C dir/x copy
    > R dir renamed
    > D file
    > N inline :2
    > data 5
    > note
    > reset refs/heads/other
    > from :2
    > tag t
    > from :2
    > tagger T <t@example.com> 1700000002 +0000
    > data 4
    > tag
    > progress halfway
    > get-mark :2
    > ls :2 file
    > cat-blob :1
    > done
    fatal: invalid raw date "now" in ident: C <c@example.com> now
    fast-import: dumping crash report to .git/fast_import_crash_PID
    [128]
    $ sort m2; git ls-tree -r imported; git log --format='%h %an %cn %s' imported; git cat-file -p t; echo nonsense | git fast-import; rm .git/fast_import_crash*; printf 'commit refs/heads/x\n' | git fast-import --quiet; printf 'feature done\n' | git fast-import; printf 'reset refs/heads/x\nfrom nothing\n' | git fast-import --quiet
    :1 45b983be36b73c0788dc9cbcb76cbb80fc7bb057
    :2 8a3f01ca23a75efa461956a40e0dfcc42ae8eb7b
    fatal: Not a valid object name imported
    fatal: ambiguous argument 'imported': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    fatal: Not a valid object name t
    fatal: unsupported command: nonsense
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: expected committer but didn't get one
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: stream ends early
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: invalid ref name or SHA1 expression: nothing
    fast-import: dumping crash report to .git/fast_import_crash_PID
    [128]
