# Branches, tags and other refs

    $ git init -q -b main
    $ git branch
    $ git commit -q --allow-empty -m one && git commit -q --allow-empty -m two
    $ git branch topic; git branch old HEAD~1; git branch
    * main
      old
      topic
    $ git branch topic
    fatal: a branch named 'topic' already exists
    [128]
    $ git branch 'bad..name'; git branch -v
    * main  6fd8782 two
      old   747d71b one
      topic 6fd8782 two
    fatal: 'bad..name' is not a valid branch name
    hint: See 'git help check-ref-format'
    hint: Disable this message with "git config set --global advice.refSyntax false"
    $ git branch 'bad..name'
    fatal: 'bad..name' is not a valid branch name
    hint: See 'git help check-ref-format'
    hint: Disable this message with "git config set --global advice.refSyntax false"
    [128]
    $ git branch -v; git branch --contains HEAD; git branch --no-contains HEAD; git branch --merged old; git branch --no-merged old
    * main  6fd8782 two
      old   747d71b one
      topic 6fd8782 two
    * main
      topic
      old
      old
    * main
      topic
    $ git branch -m topic feature/x; git branch -m nothing something
    fatal: no branch named 'nothing'
    [128]
    $ git branch -c feature/x feature/y; git branch --list 'feature/*'
      feature/x
      feature/y
    $ git branch -d old; git branch -d main
    Deleted branch old (was 747d71b).
    error: cannot delete branch 'main' used by worktree at '/w'
    [1]
    $ git commit -q --allow-empty -m three && git checkout -q -b gone && git commit -q --allow-empty -m four && git checkout -q main
    $ git branch -d gone
    error: the branch 'gone' is not fully merged
    hint: If you are sure you want to delete it, run 'git branch -D gone'
    hint: Disable this message with "git config set --global advice.forceDeleteBranch false"
    [1]
    $ git branch -D gone
    Deleted branch gone (was 75dd665).
    $ git branch --show-current; git branch --format='%(refname:short) %(objectname:short) %(upstream)' --sort=-refname
    main
    main 7011bd3 
    feature/y 6fd8782 
    feature/x 6fd8782 
    $ git branch -u feature/x; git branch -vv; git status -sb; git branch --unset-upstream; git branch --unset-upstream
    branch 'main' set up to track 'feature/x'.
      feature/x 6fd8782 two
      feature/y 6fd8782 two
    * main      7011bd3 [feature/x: ahead 1] three
    ## main...feature/x [ahead 1]
    fatal: branch 'main' has no upstream information
    [128]
    $ git branch --edit-description
    error: Terminal is dumb, but EDITOR unset
    [1]

## Switching

    $ git switch feature/x; git switch -; git switch -c made; git switch nothing
    Switched to branch 'feature/x'
    Switched to branch 'main'
    Switched to a new branch 'made'
    fatal: invalid reference: nothing
    [128]
    $ git switch --detach HEAD~1
    HEAD is now at 6fd8782 two
    $ git status; git branch
    HEAD detached at 6fd8782
    nothing to commit, working tree clean
    * (HEAD detached at 6fd8782)
      feature/x
      feature/y
      made
      main
    $ git checkout main
    Previous HEAD position was 6fd8782 two
    Switched to branch 'main'
    $ git checkout -B made HEAD~2; git log --oneline; git switch --orphan empty; git status; git checkout made
    747d71b one
    On branch empty

    No commits yet

    nothing to commit (create/copy files and use "git add" to track)
    Switched to and reset branch 'made'
    Switched to a new branch 'empty'
    Switched to branch 'made'
    $ echo x > f && git add f; git commit -qm f && git checkout main; git checkout made -- f; git status -s; git checkout made
    A  f
    Switched to branch 'main'
    Switched to branch 'made'
    $ echo mine > f && git checkout main
    error: Your local changes to the following files would be overwritten by checkout:
    	f
    Please commit your changes or stash them before you switch branches.
    Aborting
    [1]
    $ git checkout -f main; ls
    .git
    Switched to branch 'main'

## Tags

    $ git tag light; git tag -a noted -m "a note"; git tag -a -m "older" older HEAD~1
    $ git tag; git tag -n; git tag -l 'o*' 'l*'; git tag --contains HEAD~1; git tag --points-at HEAD; git tag --sort=-taggerdate
    light
    noted
    older
    light           three
    noted           a note
    older           older
    light
    older
    light
    noted
    older
    light
    noted
    older
    noted
    light
    $ git tag light; git tag -f light HEAD~1; git tag -d light nothing
    Updated tag 'light' (was 7011bd3)
    Deleted tag 'light' (was 6fd8782)
    fatal: tag 'light' already exists
    error: tag 'nothing' not found.
    [1]
    $ git tag -v noted; git cat-file tag noted
    object 7011bd349c634f190f4e67bddfaf5524c355eae3
    type commit
    tag noted
    tagger Grace <grace@example.com> 1700003540 +0100

    a note
    object 7011bd349c634f190f4e67bddfaf5524c355eae3
    type commit
    tag noted
    tagger Grace <grace@example.com> 1700003540 +0100

    a note
    error: no signature found
    $ git show noted --oneline; git describe; git describe HEAD~1; git describe --all --long HEAD~1; git describe --tags --match 'n*'; git describe --contains HEAD~2
    tag noted

    a note
    7011bd3 three
    noted
    older
    tags/older-0-g6fd8782
    noted
    older~1
    $ git describe --dirty && echo d > f && git add f; git describe --dirty=-changed; git reset -q --hard && git describe --exact-match HEAD~2; git describe --always HEAD~2
    noted
    noted-changed
    747d71b
    fatal: no tag exactly matches '747d71b01eaf435a03f313c317322584a424e76b'

## Refs by hand

    $ git for-each-ref; git for-each-ref --format='%(refname:lstrip=2) %(objecttype) %(*objectname:short) %(subject)' --sort=objecttype refs/tags refs/heads
    6fd87824312c0182287bc147ca1bf639345b9e24 commit	refs/heads/feature/x
    6fd87824312c0182287bc147ca1bf639345b9e24 commit	refs/heads/feature/y
    ca5f591f9c78d7d919e98ab66877cdf37331ca5d commit	refs/heads/made
    7011bd349c634f190f4e67bddfaf5524c355eae3 commit	refs/heads/main
    ba6f695f976748d9c533a2dfbfe1e44a41505bf3 tag	refs/tags/noted
    ccce398784cfe315da9b52c2fcdf3472e12b0e8d tag	refs/tags/older
    feature/x commit  two
    feature/y commit  two
    made commit  f
    main commit  three
    noted tag 7011bd3 a note
    older tag 6fd8782 older
    $ git for-each-ref --format='%(if)%(HEAD)%(then)* %(else)  %(end)%(align:12)%(refname:short)%(end)%(authordate:short) %(ahead-behind:main)' refs/heads --count=3
      feature/x   2023-11-14 0 1
      feature/y   2023-11-14 0 1
      made        2023-11-15 1 2
    $ git for-each-ref --shell --format='x=%(refname)' refs/heads/main; git for-each-ref --python --perl refs/heads/main
    x='refs/heads/main'
    error: more than one quoting style?
    usage: git for-each-ref [--count=<count>] [--shell|--perl|--python|--tcl]
                                    [(--sort=<key>)...] [--format=<format>]
                                    [--include-root-refs] [--points-at=<object>]
                                    [--merged[=<object>]] [--no-merged[=<object>]]
                                    [--contains[=<object>]] [--no-contains[=<object>]]
                                    [(--exclude=<pattern>)...] [--start-after=<marker>]
                                    [ --stdin | (<pattern>...)]

        -s, --[no-]shell      quote placeholders suitably for shells
        -p, --[no-]perl       quote placeholders suitably for perl
        --[no-]python         quote placeholders suitably for python
        --[no-]tcl            quote placeholders suitably for Tcl
        --[no-]omit-empty     do not output a newline after empty formatted refs

        --[no-]count <n>      show only <n> matched refs
        --[no-]format <format>
                              format to use for the output
        --[no-]start-after <marker>
                              start iteration after the provided marker
        --[no-]color[=<when>] respect format colors
        --[no-]exclude <pattern>
                              exclude refs which match pattern
        --[no-]sort <key>     field name to sort on
        --[no-]points-at <object>
                              print only refs which points at the given object
        --merged <commit>     print only refs that are merged
        --no-merged <commit>  print only refs that are not merged
        --contains <commit>   print only refs which contain the commit
        --no-contains <commit>
                              print only refs which don't contain the commit
        --[no-]ignore-case    sorting and filtering are case insensitive
        --[no-]stdin          read reference patterns from stdin
        --[no-]include-root-refs
                              also include root refs
    [129]
    $ git show-ref; git show-ref --verify refs/heads/main; git show-ref --verify refs/heads/nothing; git show-ref --heads -s main; git show-ref -d noted
    6fd87824312c0182287bc147ca1bf639345b9e24 refs/heads/feature/x
    6fd87824312c0182287bc147ca1bf639345b9e24 refs/heads/feature/y
    ca5f591f9c78d7d919e98ab66877cdf37331ca5d refs/heads/made
    7011bd349c634f190f4e67bddfaf5524c355eae3 refs/heads/main
    ba6f695f976748d9c533a2dfbfe1e44a41505bf3 refs/tags/noted
    ccce398784cfe315da9b52c2fcdf3472e12b0e8d refs/tags/older
    7011bd349c634f190f4e67bddfaf5524c355eae3 refs/heads/main
    7011bd349c634f190f4e67bddfaf5524c355eae3
    ba6f695f976748d9c533a2dfbfe1e44a41505bf3 refs/tags/noted
    7011bd349c634f190f4e67bddfaf5524c355eae3 refs/tags/noted^{}
    fatal: 'refs/heads/nothing' - not a valid ref
    $ git show-ref --exists refs/heads/main; git show-ref --exists refs/heads/nothing
    error: reference does not exist
    [2]
    $ git update-ref refs/heads/hand HEAD; git update-ref refs/heads/hand HEAD~1 HEAD; git update-ref refs/heads/hand HEAD HEAD; git update-ref -d refs/heads/hand
    fatal: update_ref failed for ref 'refs/heads/hand': cannot lock ref 'refs/heads/hand': is at 6fd87824312c0182287bc147ca1bf639345b9e24 but expected 7011bd349c634f190f4e67bddfaf5524c355eae3
    $ git update-ref --stdin <<
    > start
    > create refs/x/one HEAD
    > update refs/heads/made main
    > prepare
    > commit
    start: ok
    prepare: ok
    commit: ok
    $ git update-ref --stdin <<
    > create refs/x/two HEAD
    > verify refs/x/one 0000000000000000000000000000000000000000
    fatal: cannot lock ref 'refs/x/one': reference already exists
    [128]
    $ git show-ref | sort
    6fd87824312c0182287bc147ca1bf639345b9e24 refs/heads/feature/x
    6fd87824312c0182287bc147ca1bf639345b9e24 refs/heads/feature/y
    7011bd349c634f190f4e67bddfaf5524c355eae3 refs/heads/made
    7011bd349c634f190f4e67bddfaf5524c355eae3 refs/heads/main
    7011bd349c634f190f4e67bddfaf5524c355eae3 refs/x/one
    ba6f695f976748d9c533a2dfbfe1e44a41505bf3 refs/tags/noted
    ccce398784cfe315da9b52c2fcdf3472e12b0e8d refs/tags/older
    $ git symbolic-ref HEAD; git symbolic-ref --short HEAD; git symbolic-ref refs/x/link refs/heads/main; git symbolic-ref -d refs/x/link; git symbolic-ref HEAD refs/elsewhere
    refs/heads/main
    main
    $ git reflog; git reflog show made; git reflog exists refs/heads/main; git reflog exists refs/heads/nothing
    7011bd3 made@{0}: 
    ca5f591 made@{1}: commit: f
    747d71b made@{2}: branch: Reset to HEAD~2
    7011bd3 made@{3}: branch: Created from HEAD
    fatal: your current branch 'refs/elsewhere' does not have any commits yet
    [1]
    $ git reflog expire --expire=all refs/heads/made; git reflog show made; git reflog delete HEAD@{1}; git reflog -2; git reflog list
    HEAD
    refs/heads/feature/x
    refs/heads/feature/y
    refs/heads/made
    refs/heads/main
    error: no reflog for 'HEAD@{1}'
    fatal: your current branch 'refs/elsewhere' does not have any commits yet
    $ git rev-parse 'HEAD@{1}' 'main@{0}' '@{-1}' 'main@{yesterday}'
    HEAD@{1}
    fatal: ambiguous argument 'HEAD@{1}': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]
    $ git rev-parse --abbrev-ref HEAD '@{-1}'; git rev-parse --symbolic-full-name main; git rev-parse --verify nothing; git rev-parse --verify -q nothing
    HEAD
    refs/heads/main
    fatal: ambiguous argument 'HEAD': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    fatal: Needed a single revision
    [1]
    $ git check-ref-format heads/x; git check-ref-format 'heads/x.lock'; git check-ref-format --branch @{-1}; git check-ref-format --normalize //heads///x; git check-ref-format --allow-onelevel x
    made
    heads/x
    $ git pack-refs --all; git show-ref | wc; git branch -D made; git show-ref | wc
    7
    7
    fatal: HEAD not found below refs/heads!
