# Letters as they come

    $ git init -q -b main; printf 'one\ntwo\nthree\n' > a; git add a; git commit -qm one; mkdir m

    $ git mailinfo msg patch << END; cat msg patch
    > From: =?ISO-8859-1?Q?J=F6rg?= <j@example.com>
    > Subject: [PATCH 1/2] Re: [x] =?utf-8?B?w6QgYg==?=
    >  folded
    > Date: Mon, 1 Jan 2024 00:00:00 +0000
    > Content-Type: text/plain; charset=ISO-8859-1
    > Content-Transfer-Encoding: quoted-printable
    >
    > From: Other <o@example.com>
    > Subject: inner
    >
    > caf=E9 is =
    > one line
    > -- >8 --
    > below
    > ---
    > note
    >
    > diff --git a/a b/a
    > END
    Author: Other
    Email: o@example.com
    Subject: inner
    Date: Mon, 1 Jan 2024 00:00:00 +0000

    café is one line
    -- >8 --
    below
    ---
    note

    diff --git a/a b/a

    $ git mailinfo -k msg patch << END; cat msg; git mailinfo -b --scissors --message-id msg patch << END2; cat msg
    > From: a@example.com (Ann)
    > Subject: Re: [PATCH] [tag] text
    >
    > body
    > END
    > From: "Q, U" <q@example.com>
    > Subject: Re: [PATCH] [tag] text
    > Message-ID: <id@x>
    >
    > gone
    > -- >8 --
    > Subject: kept
    >
    > body
    > ---
    > diff --git a/x b/x
    > END2
    Author: Ann
    Email: a@example.com
    Subject: Re: [PATCH] [tag] text

    body
    Author: Q, U
    Email: q@example.com
    Subject: kept

    body
    Message-ID: <id@x>

    $ git mailinfo msg patch << END; cat msg patch
    > From: M <m@example.com>
    > Subject: parts
    > Content-Type: multipart/mixed; boundary="xx"
    >
    > --xx
    > Content-Type: text/plain; charset=utf-8
    > Content-Transfer-Encoding: base64
    >
    > SGVsbG8gdGhlcmUKc2Vjb25kIGxpbmUK
    > --xx
    > Content-Type: text/x-patch
    >
    > ---
    > diff --git a/a b/a
    > --- a/a
    > +++ b/a
    > @@ -1 +1 @@
    > -one
    > +1
    > --xx--
    > END
    Author: M
    Email: m@example.com
    Subject: parts

    Hello there
    second line
    ---
    diff --git a/a b/a
    --- a/a
    +++ b/a
    @@ -1 +1 @@
    -one
    +1

    $ git am --patch-format=hg << END; git log -1 --format='%an %ae %ad %s%n%b'; cat > m/hg << END2; git am m/hg; git log -1 --format='%an %ae %ad %s%n%b'
    > # HG changeset patch
    > # User Hugo <hugo@example.com>
    > # Date 1500000000 -7200
    > # Node ID 1234
    > # Parent 5678
    > From mercurial
    >
    > with a body
    >
    > diff --git a/a b/a
    > --- a/a
    > +++ b/a
    > @@ -1,3 +1,3 @@
    > -one
    > +1
    >  two
    >  three
    > END
    > # HG changeset patch
    > # User Hugo <hugo@example.com>
    > # Date 1500000000 25200
    > found by its first line
    >
    > diff --git a/a b/a
    > --- a/a
    > +++ b/a
    > @@ -1,3 +1,3 @@
    > -1
    > +one
    >  two
    >  three
    > END2
    Applying: From mercurial
    Hugo hugo@example.com Fri Jul 14 04:40:00 2017 +0200 From mercurial
    with a body

    Applying: found by its first line
    Hugo hugo@example.com Thu Jul 13 19:40:00 2017 -0700 found by its first line

    $ cat > m/st << END; git am m/st; git log -1 --format='%an %ae %ad %s%n%b'; echo 'This series applies on GIT commit abc' > m/series; echo p1 >> m/series; git format-patch -1 --stdout > m/p1; git reset -q --hard HEAD~1; git am m/p1; git am --patch-format=stgit-series m/series
    > second line only
    >
    > From: Stig <s@example.com>
    > Date: Tue, 2 Jan 2024 00:00:00 +0100
    >
    > with words
    > ---
    >  0 files changed
    >
    > diff --git a/a b/a
    > --- a/a
    > +++ b/a
    > @@ -1,3 +1,3 @@
    >  one
    > -two
    > +2
    >  three
    > END
    Applying: second line only
    Stig s@example.com Tue Jan 2 00:00:00 2024 +0100 second line only
    with words

    Applying: second line only
    error: could not open 'm/This series applies on GIT commit abc' for reading: No such file or directory
    fatal: Failed to split patches.
    [128]

    $ git am << END; git am --show-current-patch=diff; git am --show-current-patch=raw | wc; git status; git am --skip; git am --abort; git am --quit; git am --nonsense < /dev/null; echo junk | git am; git am --abort; git am --patch-format=nope < m/p1; git am < /dev/null; git am --abort
    > From nobody Mon Sep 17 00:00:00 2001
    > From: X <x@example.com>
    > Date: Mon, 1 Jan 2024 00:00:00 +0000
    > Subject: [PATCH] conflict
    >
    > diff --git a/a b/a
    > --- a/a
    > +++ b/a
    > @@ -1,3 +1,3 @@
    >  one
    > -zwei
    > +2
    >  three
    > END
    Applying: conflict
    Patch failed at 0001 conflict
    diff --git a/a b/a
    --- a/a
    +++ b/a
    @@ -1,3 +1,3 @@
     one
    -zwei
    +2
     three
    13
    On branch main
    You are in the middle of an am session.
      (fix conflicts and then run "git am --continue")
      (use "git am --skip" to skip this patch)
      (use "git am --abort" to restore the original branch)

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	m/
    	msg
    	patch

    nothing added to commit but untracked files present (use "git add" to track)
    Patch is empty.
    error: patch failed: a:1
    error: a: patch does not apply
    hint: Use 'git am --show-current-patch=diff' to see the failed patch
    hint: When you have resolved this problem, run "git am --continue".
    hint: If you prefer to skip this patch, run "git am --skip" instead.
    hint: To restore the original branch and stop patching, run "git am --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    fatal: Resolve operation not in progress, we are not resuming.
    fatal: Resolve operation not in progress, we are not resuming.
    error: unknown option `nonsense'
    usage: git am [<options>] [(<mbox> | <Maildir>)...]
       or: git am [<options>] (--continue | --skip | --abort)

        -i, --[no-]interactive
                              run interactively
        -n, --no-verify       bypass pre-applypatch and applypatch-msg hooks
        --verify              opposite of --no-verify
        -3, --[no-]3way       allow fall back on 3way merging if needed
        -q, --[no-]quiet      be quiet
        -s, --[no-]signoff    add a Signed-off-by trailer to the commit message
        -u, --[no-]utf8       recode into utf8 (default)
        -k, --[no-]keep       pass -k flag to git-mailinfo
        --[no-]keep-non-patch pass -b flag to git-mailinfo
        -m, --[no-]message-id pass -m flag to git-mailinfo
        --[no-]keep-cr        pass --keep-cr flag to git-mailsplit for mbox format
        -c, --[no-]scissors   strip everything before a scissors line
        --quoted-cr <action>  pass it through git-mailinfo
        --[no-]whitespace <action>
                              pass it through git-apply
        --[no-]ignore-space-change
                              pass it through git-apply
        --[no-]ignore-whitespace
                              pass it through git-apply
        --[no-]directory <root>
                              pass it through git-apply
        --[no-]exclude <path> pass it through git-apply
        --[no-]include <path> pass it through git-apply
        -C <n>                pass it through git-apply
        -p <num>              pass it through git-apply
        --[no-]patch-format <format>
                              format the patch(es) are in
        --[no-]reject         pass it through git-apply
        --[no-]resolvemsg ... override error message when patch failure occurs
        --continue            continue applying patches after resolving a conflict
        -r, --resolved        synonyms for --continue
        --skip                skip the current patch
        --abort               restore the original branch and abort the patching operation
        --quit                abort the patching operation but keep HEAD where it is
        --show-current-patch[=(diff|raw)]
                              show the patch being applied
        --retry               try to apply current patch again
        --allow-empty         record the empty patch as an empty commit
        --[no-]committer-date-is-author-date
                              lie about committer date
        --[no-]ignore-date    use current timestamp for author date
        --[no-]rerere-autoupdate
                              update the index with reused conflict resolution if possible
        -S, --[no-]gpg-sign[=<key-id>]
                              GPG-sign commits
        --empty (stop|drop|keep)
                              how to handle empty patches

    hint: When you have resolved this problem, run "git am --continue".
    hint: If you prefer to skip this patch, run "git am --skip" instead.
    hint: To record the empty patch as an empty commit, run "git am --allow-empty".
    hint: To restore the original branch and stop patching, run "git am --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    error: invalid value for '--patch-format': 'nope'
    fatal: Resolve operation not in progress, we are not resuming.
    [128]

    $ git switch -q -c topic; echo 4 >> a; git commit -qam four; git format-patch -1 -o m --subject-prefix=RFC --to=t@example.com --cc=c@example.com --in-reply-to='<x@y>' --signature=sig --add-header='X-H: 1' -v2 --base=HEAD~1; cat m/v2-0001-four.patch; git format-patch -1 --stdout --inline --signoff | grep -v boundary | wc; git format-patch -2 --cover-letter --thread=deep --stdout --from='Me <me@example.com>' --notes | grep -v Message-ID | grep -v References | grep -v In-Reply; git switch -q main; git am -3 --signoff --committer-date-is-author-date --keep-cr m/v2-0001-four.patch; git log -1 --format=fuller; git reset -q --hard HEAD~1; echo x > a; git commit -qam x; git am -3 m/v2-0001-four.patch; git diff; git am --quit; git am --abort; git reset -q --hard; git am --reject m/v2-0001-four.patch; cat a.rej; git am --abort
    m/v2-0001-four.patch
    From 8ca9ad20408d98b1b50f2d99b574b0c37cd4278f Mon Sep 17 00:00:00 2001
    In-Reply-To: <x@y>
    References: <x@y>
    From: Ada <ada@example.com>
    Date: Tue, 14 Nov 2023 23:45:20 +0100
    Subject: [RFC v2] four
    X-H: 1
    To: t@example.com
    Cc: c@example.com

    ---
     a | 1 +
     1 file changed, 1 insertion(+)

    diff --git a/a b/a
    index f04eb26..3659453 100644
    --- a/a
    +++ b/a
    @@ -1,3 +1,4 @@
     one
     2
     three
    +4

    base-commit: 7ed785fe9d5da48f2655af1f17a6fa57802ea811
    -- 
    sig

    35
    From 8ca9ad20408d98b1b50f2d99b574b0c37cd4278f Mon Sep 17 00:00:00 2001
    From: Me <me@example.com>
    Date: Thu, 1 Jan 1970 00:00:00 +0000
    Subject: [PATCH 0/2] *** SUBJECT HERE ***

    *** BLURB HERE ***

    Ada (1):
      four

    Stig (1):
      second line only

     a | 3 ++-
     1 file changed, 2 insertions(+), 1 deletion(-)

    -- 
    VERSION

    From 7ed785fe9d5da48f2655af1f17a6fa57802ea811 Mon Sep 17 00:00:00 2001
    From: Me <me@example.com>
    Date: Tue, 2 Jan 2024 00:00:00 +0100
    Subject: [PATCH 1/2] second line only

    From: Stig <s@example.com>

    with words
    ---
     a | 2 +-
     1 file changed, 1 insertion(+), 1 deletion(-)

    diff --git a/a b/a
    index 4cb29ea..f04eb26 100644
    --- a/a
    +++ b/a
    @@ -1,3 +1,3 @@
     one
    -two
    +2
     three
    -- 
    VERSION


    From 8ca9ad20408d98b1b50f2d99b574b0c37cd4278f Mon Sep 17 00:00:00 2001
    	<7ed785fe9d5da48f2655af1f17a6fa57802ea811.NOW.git.grace@example.com>
    From: Me <me@example.com>
    Date: Tue, 14 Nov 2023 23:45:20 +0100
    Subject: [PATCH 2/2] four

    From: Ada <ada@example.com>

    ---
     a | 1 +
     1 file changed, 1 insertion(+)

    diff --git a/a b/a
    index f04eb26..3659453 100644
    --- a/a
    +++ b/a
    @@ -1,3 +1,4 @@
     one
     2
     three
    +4
    -- 
    VERSION

    Applying: four
    commit 700c079085a36c33480bf736076633d4127b4e38
    Author:     Ada <ada@example.com>
    AuthorDate: Tue Nov 14 23:45:20 2023 +0100
    Commit:     Grace <grace@example.com>
    CommitDate: Tue Nov 14 23:45:20 2023 +0100

        four
        
        Signed-off-by: Grace <grace@example.com>
    Applying: four
    Using index info to reconstruct a base tree...
    M	a
    Falling back to patching base and 3-way merge...
    Auto-merging a
    CONFLICT (content): Merge conflict in a
    Patch failed at 0001 four
    diff --cc a
    index 587be6b,3659453..0000000
    --- a/a
    +++ b/a
    @@@ -1,1 -1,4 +1,8 @@@
    ++<<<<<<< HEAD
     +x
    ++=======
    + one
    + 2
    + three
    + 4
    ++>>>>>>> four
    Applying: four
    Patch failed at 0001 four
    diff a/a b/a	(rejected hunks)
    @@ -1,3 +1,4 @@
     one
     2
     three
    +4
    error: Failed to merge in the changes.
    hint: Use 'git am --show-current-patch=diff' to see the failed patch
    hint: When you have resolved this problem, run "git am --continue".
    hint: If you prefer to skip this patch, run "git am --skip" instead.
    hint: To restore the original branch and stop patching, run "git am --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    fatal: Resolve operation not in progress, we are not resuming.
    Checking patch a...
    error: while searching for:
    one
    2
    three

    error: patch failed: a:1
    Applying patch a with 1 reject...
    Rejected hunk #1.
    hint: Use 'git am --show-current-patch=diff' to see the failed patch
    hint: When you have resolved this problem, run "git am --continue".
    hint: If you prefer to skip this patch, run "git am --skip" instead.
    hint: To restore the original branch and stop patching, run "git am --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"

    $ git mailsplit -om -d3 -f4 << END; ls m; git mailsplit -b -om m/005; git mailsplit --keep-cr --mboxrd -om m/005; mkdir dir; mkdir dir/cur; mkdir dir/new; cp m/005 dir/new/1; cp m/006 dir/cur/2; git mailsplit -om dir; git am dir
    > From a Mon Sep 17 00:00:00 2001
    > From: A <a@example.com>
    > Subject: one
    >
    > >From escaped
    > From b Mon Sep 17 00:00:00 2001
    > From: B <b@example.com>
    > Subject: two
    >
    > text
    > END
    2
    005
    006
    hg
    p1
    series
    st
    v2-0001-four.patch
    1
    Patch is empty.
    fatal: unable to create 'm/0001': File exists
    fatal: unable to create 'm/0001': File exists
    hint: When you have resolved this problem, run "git am --continue".
    hint: If you prefer to skip this patch, run "git am --skip" instead.
    hint: To record the empty patch as an empty commit, run "git am --allow-empty".
    hint: To restore the original branch and stop patching, run "git am --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    [128]
