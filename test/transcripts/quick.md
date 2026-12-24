# Streams for import and export

    $ git init -q -b main; git fast-import --export-marks=marks << END; cat marks; git log --all --format='%an <%ae> %ad %s %D' --stat; git cat-file -p v1
    > feature done
    > feature date-format=raw
    > option git quiet
    > blob
    > mark :1
    > original-oid 1234
    > data 6
    > hello
    >
    > reset refs/heads/x
    > commit refs/heads/x
    > mark :2
    > author A <a@example.com> 1500000000 +0100
    > committer C <c@example.com> 1500000060 +0100
    > data <<E
    > first
    > E
    > M 100644 :1 a
    > M 100755 inline "sp ace"
    > data 3
    > hi
    > M 120000 inline l
    > data 1
    > a
    > M 040000 4b825dc642cb6eb9a060e54bf8d69288fbee4904 empty
    >
    > commit refs/heads/x
    > mark :3
    > committer C <c@example.com> 1500000120 +0100
    > data 7
    > second
    > from :2
    > R a d/b
    > C "sp ace" e
    > D l
    > N inline :2
    > data 5
    > note
    >
    > commit refs/heads/y
    > committer C <c@example.com> 1500000180 +0100
    > data 6
    > merge
    > from :3
    > merge :2
    > deleteall
    > M 100644 :1 only
    > ls :2 a
    > cat-blob :1
    > get-mark :3
    > progress half
    > checkpoint
    >
    > tag v1
    > from :3
    > original-oid 99
    > tagger T <t@example.com> 1500000240 +0100
    > data 4
    > tag
    > alias
    > mark :9
    > to :3
    >
    > done
    > END
    100644 blob ce013625030ba8dba906f756967f9e9ca394464a	a
    ce013625030ba8dba906f756967f9e9ca394464a blob 6
    hello

    320c7f041a94d3af460197125051fb030cd69bed
    progress half
    :1 ce013625030ba8dba906f756967f9e9ca394464a
    :2 45a8228af1dc3168a8fbbcdaf168316c435d2e61
    :3 320c7f041a94d3af460197125051fb030cd69bed
    :9 320c7f041a94d3af460197125051fb030cd69bed
    C <c@example.com> Fri Jul 14 03:43:00 2017 +0100 merge y
    C <c@example.com> Fri Jul 14 03:42:00 2017 +0100 second tag: v1, x

     45a8228af1dc3168a8fbbcdaf168316c435d2e61 | 1 +
     a => d/b                                 | 0
     e                                        | 1 +
     l                                        | 1 -
     4 files changed, 2 insertions(+), 1 deletion(-)
    A <a@example.com> Fri Jul 14 03:40:00 2017 +0100 first 

     a      | 1 +
     l      | 1 +
     sp ace | 1 +
     3 files changed, 3 insertions(+)
    object 320c7f041a94d3af460197125051fb030cd69bed
    type commit
    tag v1
    tagger T <t@example.com> 1500000240 +0100

    tag

    $ git fast-export --all; git fast-export --signed-tags=strip --tag-of-filtered-object=rewrite --show-original-ids --no-data v1 -- a; git fast-export --anonymize --all | grep -v data | wc; git fast-export --full-tree --reference-excluded-parents x~1..x; git fast-export --export-marks=m2 --use-done-feature --mark-tags x v1 | grep mark; git fast-export --import-marks=m2 --all | grep commit; git fast-export --refspec=refs/heads/x:refs/heads/z x | grep z; git fast-export --progress=1 x | grep progress; git fast-export --reencode=yes --signed-commits=warn --fake-missing-tagger -C -C x | grep -v data | wc; git fast-export --nonsense
    blob
    mark :1
    data 6
    hello

    blob
    mark :2
    data 1
    a
    blob
    mark :3
    data 3
    hi

    reset refs/heads/y
    commit refs/heads/y
    mark :4
    author A <a@example.com> 1500000000 +0100
    committer C <c@example.com> 1500000060 +0100
    data 6
    first
    M 100644 :1 a
    M 120000 :2 l
    M 100755 :3 "sp ace"

    blob
    mark :5
    data 5
    note

    commit refs/heads/x
    mark :6
    author C <c@example.com> 1500000120 +0100
    committer C <c@example.com> 1500000120 +0100
    data 7
    second
    from :4
    M 100644 :5 45a8228af1dc3168a8fbbcdaf168316c435d2e61
    D a
    M 100644 :1 d/b
    M 100755 :3 e
    D l

    commit refs/heads/y
    mark :7
    author C <c@example.com> 1500000180 +0100
    committer C <c@example.com> 1500000180 +0100
    data 6
    merge
    from :6
    merge :4
    D 45a8228af1dc3168a8fbbcdaf168316c435d2e61
    D d/b
    D e
    M 100644 :1 only
    D "sp ace"

    tag v1
    from :6
    tagger T <t@example.com> 1500000240 +0100
    data 4
    tag

    57
    blob
    mark :1
    data 5
    note

    blob
    mark :2
    data 6
    hello

    blob
    mark :3
    data 3
    hi

    commit refs/heads/x
    mark :4
    author C <c@example.com> 1500000120 +0100
    committer C <c@example.com> 1500000120 +0100
    data 7
    second
    from 45a8228af1dc3168a8fbbcdaf168316c435d2e61
    deleteall
    M 100644 :1 45a8228af1dc3168a8fbbcdaf168316c435d2e61
    M 100644 :2 d/b
    M 100755 :3 e
    M 100755 :3 "sp ace"

    mark :1
    mark :2
    mark :3
    mark :4
    mark :5
    mark :6
    mark :7
    commit refs/heads/y
    committer C <c@example.com> 1500000180 +0100
    reset refs/heads/z
    commit refs/heads/z
    commit refs/heads/z
    progress 1 objects
    progress 2 objects
    progress 3 objects
    progress 4 objects
    progress 5 objects
    progress 6 objects
    36
    fatal: ambiguous argument 'a': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    usage: git fast-export [<options>] [<revision-range>] [[--] <path>...]

        --[no-]progress <n>   show progress after <n> objects
        --[no-]signed-tags <mode>
                              select handling of signed tags
        --[no-]signed-commits <mode>
                              select handling of signed commits
        --[no-]tag-of-filtered-object <mode>
                              select handling of tags that tag filtered objects
        --[no-]reencode <mode>
                              select handling of commit messages in an alternate encoding
        --[no-]export-marks <file>
                              dump marks to this file
        --[no-]import-marks <file>
                              import marks from this file
        --[no-]import-marks-if-exists <file>
                              import marks from this file if it exists
        --[no-]fake-missing-tagger
                              fake a tagger when tags lack one
        --[no-]full-tree      output full tree for each commit
        --[no-]use-done-feature
                              use the done feature to terminate the stream
        --no-data             skip output of blob data
        --data                opposite of --no-data
        --[no-]refspec <refspec>
                              apply refspec to exported refs
        --[no-]anonymize      anonymize output
        --anonymize-map <from:to>
                              convert <from> to <to> in anonymized output
        --[no-]reference-excluded-parents
                              reference parents which are not in fast-export stream by object id
        --[no-]show-original-ids
                              show original object ids of blobs/commits
        --[no-]mark-tags      label tags with mark ids
    [129]

    $ git fast-export --all > all; git init -q c; cd c; git fast-import --quiet --import-marks-if-exists=none --export-marks=out --active-branches=1 --depth=2 --max-pack-size=1m --date-format=raw-permissive < ../all; git log --all --oneline --graph; git fast-import --force --quiet --relative-marks --export-marks=rel --date-format=now << END; ls .git/info/fast-import; git log -1 --format=%s n; cd ..
    > commit refs/heads/n
    > committer N <n@example.com> now
    > data 1
    > n
    > END
    *   24ec23d merge
    |\  
    * | 320c7f0 second
    |/  
    * 45a8228 first
    rel
    n

    $ git fast-import --date-format=rfc2822 --quiet << END; git log -1 --format=%ad r; echo nonsense | git fast-import; echo 'M 100644 :1 a' | git fast-import --quiet; printf 'blob\nmark 1\n' | git fast-import --quiet; printf 'commit refs/heads/q\ncommitter x\n' | git fast-import --quiet; printf 'commit refs/heads/q\ncommitter X <x> 1 +0\ndata 1\nx\nM 100644 :77 a\n' | git fast-import --quiet; printf 'commit refs/heads/q\ncommitter X <x> 1 +0000\ndata 1\nx\nfrom :77\n' | git fast-import --quiet; printf 'feature nothing\n' | git fast-import; printf 'feature done\n' | git fast-import; printf 'data 5\nab' | git fast-import; git fast-import --nonsense; rm .git/fast_import_crash_*; printf 'reset refs/heads/x\nfrom refs/heads/y\n\n' | git fast-import --quiet; printf 'reset refs/heads/y\nfrom v1\n\n' | git fast-import --quiet; git log --oneline -1 x
    > commit refs/heads/r
    > committer R <r@example.com> Tue, 4 Jul 2023 10:11:12 +0300
    > data 1
    > r
    > END
    Tue Jul 4 10:11:12 2023 +0300
    24ec23d merge
    fatal: unsupported command: nonsense
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: unsupported command: M 100644 :1 a
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: expected 'data n' command, found: mark 1
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: missing < in ident string: x
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: mark :77 not declared
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: mark :77 not declared
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: this version of fast-import does not support feature nothing.
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: stream ends early
    fast-import: dumping crash report to .git/fast_import_crash_PID
    fatal: unsupported command: data 5
    fast-import: dumping crash report to .git/fast_import_crash_PID
    error: unknown option `nonsense'
    usage: git fast-import [<options>]

    Common
        --date-format <fmt>   format of the commit/tag dates
        --stats               display some basic statistics (objects, packfiles and memory)
        --quiet               disable the output shown by --stats
        --force               force updating modified existing branches
        --done                require a terminating 'done' command
        --max-pack-size <n>   maximum size of each output pack file
        --big-file-threshold <n>
                              maximum size of a blob that will be deltified
        --depth <n>           maximum delta depth
        --active-branches <n> maximum number of branches to maintain active

    Marks
        --import-marks <file> import marks from <file>
        --import-marks-if-exists <file>
                              import marks from <file> if it exists
        --export-marks <file> dump marks to <file>
        --[no-]relative-marks are --(import|export)-marks= paths relative to '.git/info/fast-import'?

    Submodule rewrite
        --rewrite-submodules-from <name:filename>
                              rewrite object IDs for submodule <name> from <filename>
        --rewrite-submodules-to <name:filename>
                              rewrite object IDs for submodule <name> to <filename>

    Signing
        --signed-commits <mode>
                              how to handle signed commits
        --signed-tags <mode>  how to handle signed tags

    warning: not updating refs/heads/y (new tip 320c7f041a94d3af460197125051fb030cd69bed does not contain 24ec23dbe33be103b8d120f25551ebc392619241)
