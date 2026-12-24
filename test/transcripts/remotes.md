# Other repositories

    $ git init -q -b main origin && cd origin && seq 5 > n && git add . && git commit -qm one && git tag v1 && git branch topic && cd ..
    $ git clone origin work && cd work && git remote set-url origin ../origin && git remote -v && git branch -a -vv && git config list --local | grep remote
    origin	../origin (fetch)
    origin	../origin (push)
    * main                 422ca19 [origin/main] one
      remotes/origin/HEAD  -> origin/main
      remotes/origin/main  422ca19 one
      remotes/origin/topic 422ca19 one
    remote.origin.url=../origin
    remote.origin.fetch=+refs/heads/*:refs/remotes/origin/*
    branch.main.remote=origin
    Cloning into 'work'...
    done.

## Fetching

    $ git -C ../origin commit -q --allow-empty -m two; git -C ../origin branch -d topic; git -C ../origin branch other; git -C ../origin tag v2
    Deleted branch topic (was 422ca19).
    $ git fetch; git status -sb; git fetch --prune; git log --oneline --all; cat .git/FETCH_HEAD
    ## main...origin/main [behind 1]
    72481dd two
    422ca19 one
    72481dd8af3761311963b568535a4545ff850ce7		branch 'main' of ../origin
    72481dd8af3761311963b568535a4545ff850ce7	not-for-merge	branch 'other' of ../origin
    From ../origin
       422ca19..72481dd  main       -> origin/main
     * [new branch]      other      -> origin/other
     * [new tag]         v2         -> v2
    From ../origin
     - [deleted]         (none)     -> origin/topic
    $ git fetch origin main:copy; git fetch origin main:main; git fetch origin nothing; git fetch --dry-run origin v1:refs/tags/v1b; git fetch ../nowhere
    From ../origin
     * [new branch]      main       -> copy
    fatal: refusing to fetch into branch 'refs/heads/main' checked out at '/w/work'
    fatal: couldn't find remote ref nothing
    From ../origin
     * [new tag]         v1         -> v1b
    fatal: '../nowhere' does not appear to be a git repository
    fatal: Could not read from remote repository.

    Please make sure you have the correct access rights
    and the repository exists.
    [128]
    $ git pull; git pull --rebase; git log --oneline
    Updating 422ca19..72481dd
    Fast-forward
    Already up to date.
    72481dd two
    422ca19 one
    $ git fetch --verbose; git fetch --all; git fetch --multiple origin; git ls-remote; git ls-remote --heads origin; git ls-remote --symref origin HEAD; git ls-remote --exit-code origin 'x*'
    Fetching origin
    72481dd8af3761311963b568535a4545ff850ce7	HEAD
    72481dd8af3761311963b568535a4545ff850ce7	refs/heads/main
    72481dd8af3761311963b568535a4545ff850ce7	refs/heads/other
    422ca19a6386baeaa001d517a5b50746bd338256	refs/tags/v1
    72481dd8af3761311963b568535a4545ff850ce7	refs/tags/v2
    72481dd8af3761311963b568535a4545ff850ce7	refs/heads/main
    72481dd8af3761311963b568535a4545ff850ce7	refs/heads/other
    ref: refs/heads/main	HEAD
    72481dd8af3761311963b568535a4545ff850ce7	HEAD
    From ../origin
     = [up to date]      main       -> origin/main
     = [up to date]      other      -> origin/other
    From ../origin
    [2]
    $ git -C ../origin commit -q --allow-empty -m three; git commit -q --allow-empty -m "here"; git status; git pull; git pull --ff-only
    On branch main
    Your branch is ahead of 'origin/main' by 1 commit.
      (use "git push" to publish your local commits)

    nothing to commit, working tree clean
    From ../origin
       72481dd..df8a5f5  main       -> origin/main
    hint: You have divergent branches and need to specify how to reconcile them.
    hint: You can do so by running one of the following commands sometime before
    hint: your next pull:
    hint:
    hint:   git config pull.rebase false  # merge
    hint:   git config pull.rebase true   # rebase
    hint:   git config pull.ff only       # fast-forward only
    hint:
    hint: You can replace "git config" with "git config --global" to set a default
    hint: preference for all repositories. You can also pass --rebase, --no-rebase,
    hint: or --ff-only on the command line to override the configured default per
    hint: invocation.
    fatal: Need to specify how to reconcile divergent branches.
    hint: Diverging branches can't be fast-forwarded, you need to either:
    hint:
    hint: 	git merge --no-ff
    hint:
    hint: or:
    hint:
    hint: 	git rebase
    hint:
    hint: Disable this message with "git config set --global advice.diverging false"
    fatal: Not possible to fast-forward, aborting.
    [128]
    $ git pull --no-rebase --no-edit; git log --oneline --graph
    Merge made by the 'ort' strategy.
    *   3dd320a Merge branch 'main' of ../origin
    |\  
    | * df8a5f5 three
    * | a75cbff here
    |/  
    * 72481dd two
    * 422ca19 one

## Pushing

    $ git push
    remote: error: refusing to update checked out branch: refs/heads/main        
    remote: error: By default, updating the current branch in a non-bare repository        
    remote: is denied, because it will make the index and work tree inconsistent        
    remote: with what you pushed, and will require 'git reset --hard' to match        
    remote: the work tree to HEAD.        
    remote: 
    remote: You can set the 'receive.denyCurrentBranch' configuration variable        
    remote: to 'ignore' or 'warn' in the remote repository to allow pushing into        
    remote: its current branch; however, this is not recommended unless you        
    remote: arranged to update its work tree to match what you pushed in some        
    remote: other way.        
    remote: 
    remote: To squelch this message and still keep the default behaviour, set        
    remote: 'receive.denyCurrentBranch' configuration variable to 'refuse'.        
    To ../origin
     ! [remote rejected] main -> main (branch is currently checked out)
    error: failed to push some refs to '../origin'
    [1]
    $ git -C ../origin switch -q other; git push; git status -sb; git push
    ## main...origin/main
    To ../origin
       df8a5f5..3dd320a  main -> main
    Everything up-to-date
    $ git switch -q -c feature; git commit -q --allow-empty -m "feature"; git push; git push -u origin feature; git push origin feature:refs/heads/x feature:refs/tags/t
    branch 'feature' set up to track 'origin/feature'.
    fatal: The current branch feature has no upstream branch.
    To push the current branch and set the remote as upstream, use

        git push --set-upstream origin feature

    To have this happen automatically for branches without a tracking
    upstream, see 'push.autoSetupRemote' in 'git help config'.

    To ../origin
     * [new branch]      feature -> feature
    To ../origin
     * [new branch]      feature -> x
     * [new tag]         feature -> t
    $ git commit -q --amend --allow-empty -m "feature again"; git push; git push --force-with-lease; git push --force-with-lease=feature:v1 origin feature; git push --force -q
    To ../origin
     ! [rejected]        feature -> feature (non-fast-forward)
    error: failed to push some refs to '../origin'
    hint: Updates were rejected because the tip of your current branch is behind
    hint: its remote counterpart. If you want to integrate the remote changes,
    hint: use 'git pull' before pushing again.
    hint: See the 'Note about fast-forwards' in 'git push --help' for details.
    To ../origin
     + 9620fba...f477c64 feature -> feature (forced update)
    Everything up-to-date
    $ git push --dry-run origin :x; git push --delete origin x nothing; git push --porcelain origin :x feature:y; git push --tags; git push --all; git push --mirror --dry-run
    To ../origin
    -	:refs/heads/x	[deleted]
    *	refs/heads/feature:refs/heads/y	[new branch]
    Done
    To ../origin
     - [deleted]         x
    error: unable to delete 'nothing': remote ref does not exist
    error: failed to push some refs to '../origin'
    Everything up-to-date
    To ../origin
     * [new branch]      copy -> copy
    To ../origin
     - [deleted]         other
     - [deleted]         y
     - [deleted]         t
     * [new reference]   origin/HEAD -> origin/HEAD
     * [new reference]   origin/copy -> origin/copy
     * [new reference]   origin/feature -> origin/feature
     * [new reference]   origin/main -> origin/main
     * [new reference]   origin/other -> origin/other
     * [new reference]   origin/y -> origin/y
    $ git push origin nothing; git push --atomic origin main~1:main feature:z; git push ../nowhere main; git push --prune --dry-run origin 'refs/heads/*'
    error: src refspec nothing does not match any
    error: failed to push some refs to '../origin'
    error: atomic push failed for ref refs/heads/main. status: 2
    To ../origin
     ! [rejected]        main~1 -> main (non-fast-forward)
     ! [rejected]        feature -> z (atomic push failed)
    error: failed to push some refs to '../origin'
    hint: Updates were rejected because a pushed branch tip is behind its remote
    hint: counterpart. If you want to integrate the remote changes, use 'git pull'
    hint: before pushing again.
    hint: See the 'Note about fast-forwards' in 'git push --help' for details.
    fatal: '../nowhere' does not appear to be a git repository
    fatal: Could not read from remote repository.

    Please make sure you have the correct access rights
    and the repository exists.
    To ../origin
     - [deleted]         other
     - [deleted]         y
    $ git -C ../origin config receive.denyDeletes true; git push origin :y; git push -o x origin main
    remote: error: denying ref deletion for refs/heads/y        
    To ../origin
     ! [remote rejected] y (deletion prohibited)
    error: failed to push some refs to '../origin'
    fatal: the receiving end does not support push options
    fatal: the remote end hung up unexpectedly
    [128]

## Managing remotes

    $ git remote add up ../origin; git remote add up ../origin; git remote; git remote get-url up; git remote set-url --add --push up ../elsewhere; git remote -v
    origin
    up
    ../origin
    origin	../origin (fetch)
    origin	../origin (push)
    up	../origin (fetch)
    up	../elsewhere (push)
    error: remote up already exists.
    $ git remote update; git remote show origin; git remote show -n up; git remote rename up top; git branch -r; git remote set-branches top main; git remote prune top --dry-run; git remote set-head top main; git remote set-head top -a
    Fetching origin
    Fetching up
    * remote origin
      Fetch URL: ../origin
      Push  URL: ../origin
      HEAD branch: other
      Remote branches:
        copy    tracked
        feature tracked
        main    tracked
        other   tracked
        y       tracked
      Local branches configured for 'git pull':
        feature merges with remote feature
        main    merges with remote main
      Local refs configured for 'git push':
        copy    pushes to copy    (up to date)
        feature pushes to feature (up to date)
        main    pushes to main    (up to date)
    * remote up
      Fetch URL: ../origin
      Push  URL: ../elsewhere
      HEAD branch: (not queried)
      Remote branches: (status not queried)
        copy
        feature
        main
        other
        y
      Local ref configured for 'git push' (status not queried):
        (matching) pushes to (matching)
      origin/HEAD -> origin/main
      origin/copy
      origin/feature
      origin/main
      origin/other
      origin/y
      top/HEAD -> top/other
      top/copy
      top/feature
      top/main
      top/other
      top/y
    'top/HEAD' has changed from 'main' and now points to 'other'
    From ../origin
     * [new tag]         t          -> t
    From ../origin
     * [new branch]      copy       -> up/copy
     * [new branch]      feature    -> up/feature
     * [new branch]      main       -> up/main
     * [new branch]      other      -> up/other
     * [new branch]      y          -> up/y
    $ git remote remove top; git remote remove top; git branch -r; git remote add bad..name x; git remote nonsense
      origin/HEAD -> origin/main
      origin/copy
      origin/feature
      origin/main
      origin/other
      origin/y
      top/HEAD -> top/other
      top/copy
      top/feature
      top/other
      top/y
    error: No such remote: 'top'
    fatal: 'bad..name' is not a valid remote name
    error: unknown subcommand: `nonsense'
    usage: git remote [-v | --verbose]
       or: git remote add [-t <branch>] [-m <master>] [-f] [--tags | --no-tags] [--mirror=<fetch|push>] <name> <url>
       or: git remote rename [--[no-]progress] <old> <new>
       or: git remote remove <name>
       or: git remote set-head <name> (-a | --auto | -d | --delete | <branch>)
       or: git remote [-v | --verbose] show [-n] <name>
       or: git remote prune [-n | --dry-run] <name>
       or: git remote [-v | --verbose] update [-p | --prune] [(<group> | <remote>)...]
       or: git remote set-branches [--add] <name> <branch>...
       or: git remote get-url [--push] [--all] <name>
       or: git remote set-url [--push] <name> <newurl> [<oldurl>]
       or: git remote set-url --add <name> <newurl>
       or: git remote set-url --delete <name> <url>

        -v, --[no-]verbose    be verbose; must be placed before a subcommand
    [129]

## Other ways to clone

    $ cd .. && git clone --bare origin bare.git; git clone --mirror -q origin mirror.git; git -C mirror.git config get --all --show-names --regexp 'remote.*'; git clone origin work; git clone nowhere
    remote.origin.url /w/origin
    remote.origin.tagopt --no-tags
    remote.origin.fetch +refs/*:refs/*
    remote.origin.mirror true
    Cloning into bare repository 'bare.git'...
    done.
    fatal: destination path 'work' already exists and is not an empty directory.
    fatal: repository 'nowhere' does not exist
    [128]
    $ git clone -q --branch v1 origin tagged; git -C tagged status; git clone -b nothing origin x; git clone --no-checkout -q -o other origin nocheck; git -C nocheck status -s; git -C nocheck branch -a
    Not currently on any branch.
    nothing to commit, working tree clean
    D  n
    * other
      remotes/other/HEAD -> other/other
      remotes/other/copy
      remotes/other/feature
      remotes/other/main
      remotes/other/other
      remotes/other/y
    Note: switching to '422ca19a6386baeaa001d517a5b50746bd338256'.

    You are in 'detached HEAD' state. You can look around, make experimental
    changes and commit them, and you can discard any commits you make in this
    state without impacting any branches by switching back to a branch.

    If you want to create a new branch to retain commits you create, you may
    do so (now or later) by using -c with the switch command. Example:

      git switch -c <new-branch-name>

    Or undo this operation with:

      git switch -

    Turn off this advice by setting config variable advice.detachedHead to false

    Cloning into 'x'...
    fatal: Remote branch nothing not found in upstream origin
    $ git clone -q --depth 1 file://$PWD/origin shallow; git -C shallow log --oneline; git -C shallow rev-parse --is-shallow-repository; git -C shallow fetch -q --deepen 1; git -C shallow log --oneline; git -C shallow fetch -q --unshallow; git -C shallow log --oneline
    72481dd two
    true
    72481dd two
    422ca19 one
    72481dd two
    422ca19 one
    $ git clone -q --single-branch --no-tags origin single; git -C single branch -a; git -C single tag; git clone -q --filter=blob:none --no-checkout file://$PWD/origin partial; git -C partial rev-list --objects --missing=print --all
    * other
      remotes/origin/HEAD -> origin/other
      remotes/origin/other
    f477c644402735426d95fda3a6711789a8603939
    9620fba02f8be7bc11d6324cca982f9860f8c9aa
    3dd320a30b6f1f1e13fa29b43d261fc91f542ced
    a75cbff02b20fd2e407a08bca63130a10f417198
    df8a5f587a273d0b9b3218e5d9f2f184dd846f69
    72481dd8af3761311963b568535a4545ff850ce7
    422ca19a6386baeaa001d517a5b50746bd338256
    0b499eb7d199ff498ea408fb52bad836f9bd065f 
    8a1218a1024a212bb3db30becd860315f9f3ac52 n
    warning: filtering not recognized by server, ignoring

## Bundles

    $ cd work && git bundle create ../all.bundle --all; git bundle verify ../all.bundle; git bundle list-heads ../all.bundle; git bundle create ../part.bundle main~1..main; git bundle verify ../part.bundle; cd ..
    The bundle contains these 18 refs:
    72481dd8af3761311963b568535a4545ff850ce7 refs/heads/copy
    f477c644402735426d95fda3a6711789a8603939 refs/heads/feature
    3dd320a30b6f1f1e13fa29b43d261fc91f542ced refs/heads/main
    3dd320a30b6f1f1e13fa29b43d261fc91f542ced refs/remotes/origin/HEAD
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/origin/copy
    f477c644402735426d95fda3a6711789a8603939 refs/remotes/origin/feature
    3dd320a30b6f1f1e13fa29b43d261fc91f542ced refs/remotes/origin/main
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/origin/other
    f477c644402735426d95fda3a6711789a8603939 refs/remotes/origin/y
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/top/HEAD
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/top/copy
    f477c644402735426d95fda3a6711789a8603939 refs/remotes/top/feature
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/top/other
    f477c644402735426d95fda3a6711789a8603939 refs/remotes/top/y
    9620fba02f8be7bc11d6324cca982f9860f8c9aa refs/tags/t
    422ca19a6386baeaa001d517a5b50746bd338256 refs/tags/v1
    72481dd8af3761311963b568535a4545ff850ce7 refs/tags/v2
    f477c644402735426d95fda3a6711789a8603939 HEAD
    The bundle records a complete history.
    The bundle uses this hash algorithm: sha1
    72481dd8af3761311963b568535a4545ff850ce7 refs/heads/copy
    f477c644402735426d95fda3a6711789a8603939 refs/heads/feature
    3dd320a30b6f1f1e13fa29b43d261fc91f542ced refs/heads/main
    3dd320a30b6f1f1e13fa29b43d261fc91f542ced refs/remotes/origin/HEAD
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/origin/copy
    f477c644402735426d95fda3a6711789a8603939 refs/remotes/origin/feature
    3dd320a30b6f1f1e13fa29b43d261fc91f542ced refs/remotes/origin/main
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/origin/other
    f477c644402735426d95fda3a6711789a8603939 refs/remotes/origin/y
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/top/HEAD
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/top/copy
    f477c644402735426d95fda3a6711789a8603939 refs/remotes/top/feature
    72481dd8af3761311963b568535a4545ff850ce7 refs/remotes/top/other
    f477c644402735426d95fda3a6711789a8603939 refs/remotes/top/y
    9620fba02f8be7bc11d6324cca982f9860f8c9aa refs/tags/t
    422ca19a6386baeaa001d517a5b50746bd338256 refs/tags/v1
    72481dd8af3761311963b568535a4545ff850ce7 refs/tags/v2
    f477c644402735426d95fda3a6711789a8603939 HEAD
    The bundle contains this ref:
    3dd320a30b6f1f1e13fa29b43d261fc91f542ced refs/heads/main
    The bundle requires these 2 refs:
    a75cbff02b20fd2e407a08bca63130a10f417198 
    72481dd8af3761311963b568535a4545ff850ce7 
    The bundle uses this hash algorithm: sha1
    ../all.bundle is okay
    ../part.bundle is okay
    $ git clone all.bundle fromall; git -C fromall log --oneline --all; git init -q empty; git -C empty fetch ../part.bundle main; git -C empty bundle verify ../part.bundle
    f477c64 feature again
    9620fba feature
    3dd320a Merge branch 'main' of ../origin
    a75cbff here
    df8a5f5 three
    72481dd two
    422ca19 one
    Cloning into 'fromall'...
    error: Repository lacks these prerequisite commits:
    error: a75cbff02b20fd2e407a08bca63130a10f417198 
    error: 72481dd8af3761311963b568535a4545ff850ce7 
    error: Repository lacks these prerequisite commits:
    error: a75cbff02b20fd2e407a08bca63130a10f417198 
    error: 72481dd8af3761311963b568535a4545ff850ce7 
    [1]
