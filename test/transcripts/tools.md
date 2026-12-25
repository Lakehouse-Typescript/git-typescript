# Other programs that show and merge

<!-- only: disk -->

    $ git init -q -b main; mkdir d; echo 1 > a; echo 2 > d/b; ln -s a l; git add .; git commit -qm one; echo 11 > a; echo 22 > d/b; rm l; ln -s d l; git config set diff.tool mine; git config set difftool.mine.cmd 'echo "$MERGED: $LOCAL $REMOTE" | sed "s,/tmp/[^ ]*/,TMP/,g"; cat "$LOCAL" "$REMOTE" || exit 1'; git difftool -y a; git difftool -y HEAD -- d; git config set difftool.prompt false; git difftool a; git difftool -x 'diff -u --label a --label b' a; git difftool --tool=nope -y a; git config set difftool.trustExitCode true; git difftool -y -x false; git difftool --no-index -y a d/b; git difftool
    a: TMP/a a
    1
    11
    d/b: TMP/b d/b
    2
    22
    a: TMP/a a
    1
    11
    --- a
    +++ b
    @@ -1 +1 @@
    -1
    +11
    a: a d/b
    11
    22
    a: TMP/a a
    1
    11
    d/b: TMP/b d/b
    2
    22
    l: TMP/l TMP/l
    ad\
    error: difftool.nope.cmd not set for tool 'nope'
    fatal: external diff died, stopping at a
    fatal: external diff died, stopping at a

    $ git config set difftool.all.cmd 'ls -R "$LOCAL" "$REMOTE" | grep -v ^/ ; cat "$REMOTE"/a "$REMOTE"/l; echo changed > "$REMOTE"/a'; git difftool -d -t all; cat a; git status -s; git difftool -d --no-symlinks -t all HEAD; cat a; git difftool -d -t all --cached; git difftool -g -d; git difftool --gui --tool=mine -y a; git difftool --rotate-to=d/b -y; git difftool --skip-to=d/b -y
    a
    d
    l

    b

    a
    d
    l

    b
    11
    d
    changed
     M a
     M d/b
     M l
    a
    d
    l

    b

    a
    d
    l

    b
    changed
    d
    changed
    : TMP/ TMP/
    d/b: TMP/b d/b
    2
    22
    l: TMP/l TMP/l
    ada: TMP/a a
    1
    changed
    d/b: TMP/b d/b
    2
    22
    l: TMP/l TMP/l
    ad\
    cat: /tmp/git-difftool.XXXXXX/left/: Is a directory
    cat: /tmp/git-difftool.XXXXXX/right/: Is a directory
    warning: failed: 1
    fatal: options '--gui' and '--tool' cannot be used together

    $ git difftool --tool-help | head -1; git difftool --tool-help | grep "araxis "; git difftool --tool-help | grep "Use Vim" | head -1; git mergetool --tool-help | head -1; git mergetool --tool-help | grep "araxis "; git mergetool --tool-help | grep "Use Vim" | head -1; git checkout -q .; git switch -q -c side; echo side > a; git rm -q d/b; git commit -qam side; git switch -q main; echo main > a; echo main > d/b; git commit -qam main; git merge side; git config set mergetool.mine.cmd 'cat "$BASE" "$LOCAL" "$REMOTE" > "$MERGED"'; git config set mergetool.mine.trustExitCode true; git config set merge.tool mine; git mergetool -y a; cat a; git status -s; echo m | git mergetool -y; git status -s; ls; git config set mergetool.keepBackup false; git reset -q --hard; git merge -q side; git config set mergetool.bad.cmd false; git config set mergetool.bad.trustExitCode true; git mergetool -y -t bad a; git status -s; git mergetool --tool=nope a; git mergetool -y nothere; echo a > order; git mergetool -y -O./order a; git merge --abort; git mergetool
    'git difftool --tool=<tool>' may be set to one of the following:
    		araxis           Use Araxis Merge (requires a graphical session)
    		vimdiff          Use Vim
    'git mergetool --tool=<tool>' may be set to one of the following:
    		araxis           Use Araxis Merge (requires a graphical session)
    		vimdiff          Use Vim with a custom layout (see `git help mergetool`'s `BACKEND SPECIFIC HINTS` section)
    Auto-merging a
    CONFLICT (content): Merge conflict in a
    CONFLICT (modify/delete): d/b deleted in side and modified in HEAD.  Version HEAD of d/b left in tree.
    Automatic merge failed; fix conflicts and then commit the result.
    Merging:
    a

    Normal merge conflict for 'a':
      {local}: modified file
      {remote}: modified file
    1
    main
    side
    M  a
    UD d/b
    ?? a.orig
    Merging:
    d/b

    Deleted merge conflict for 'd/b':
      {local}: modified file
      {remote}: deleted
    Use (m)odified or (d)eleted file, or (a)bort? M  a
    ?? a.orig
    ?? d/b.orig
    .git
    a
    a.orig
    d
    l
    Auto-merging a
    CONFLICT (content): Merge conflict in a
    CONFLICT (modify/delete): d/b deleted in side and modified in HEAD.  Version HEAD of d/b left in tree.
    Automatic merge failed; fix conflicts and then commit the result.
    Merging:
    a

    Normal merge conflict for 'a':
      {local}: modified file
      {remote}: modified file
    UU a
    UD d/b
    ?? a.orig
    ?? d/b.orig
    Merging:
    a

    No files need merging
    Merging:
    a

    Normal merge conflict for 'a':
      {local}: modified file
      {remote}: modified file
    No files need merging
    merge of a failed
    error: mergetool.nope.cmd not set for tool 'nope'
