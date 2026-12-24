# History

    $ git init -q -b main
    $ echo 1 > a && git add . && git commit -qm "add a"
    $ echo 2 >> a && GIT_AUTHOR_NAME=Zoe GIT_AUTHOR_EMAIL=zoe@example.com git commit -qam "change a" -m "With a body.\n\nReviewed-by: Bob <bob@example.com>"
    $ git tag v1; git tag -a -m "second release" v2
    $ git checkout -q -b topic && mkdir lib && seq 10 > lib/b && git add . && git commit -qm "topic: add b"
    $ git checkout -q main && echo 3 >> a && git commit -qam "main goes on"
    $ git merge -q --no-ff -m "merge topic" topic
    $ git mv lib/b lib/c && echo 11 >> lib/c && git commit -qam "rename b"

## Shapes

    $ git log --oneline
    d539eab rename b
    e33ad50 merge topic
    abe2046 main goes on
    8d13166 topic: add b
    7c6228a change a
    e8d3d60 add a
    $ git log --oneline --graph --all --decorate
    * d539eab (HEAD -> main) rename b
    *   e33ad50 merge topic
    |\  
    | * 8d13166 (topic) topic: add b
    * | abe2046 main goes on
    |/  
    * 7c6228a (tag: v2, tag: v1) change a
    * e8d3d60 add a
    $ git log --graph --format='%h %s%n%b' -4
    * d539eab rename b
    | 
    *   e33ad50 merge topic
    |\  
    | | 
    | * 8d13166 topic: add b
    | | 
    * | abe2046 main goes on
    |/  
    |   
    $ git log --oneline --topo-order --reverse; git log --oneline --date-order -3; git log --oneline --author-date-order -2
    e8d3d60 add a
    7c6228a change a
    abe2046 main goes on
    8d13166 topic: add b
    e33ad50 merge topic
    d539eab rename b
    d539eab rename b
    e33ad50 merge topic
    abe2046 main goes on
    d539eab rename b
    e33ad50 merge topic
    $ git log --oneline --first-parent; git log --oneline --merges; git log --oneline --no-merges --skip=1 -n2
    d539eab rename b
    e33ad50 merge topic
    abe2046 main goes on
    7c6228a change a
    e8d3d60 add a
    e33ad50 merge topic
    abe2046 main goes on
    8d13166 topic: add b
    $ git log --format=short -2; git log --format=full -1; git log --format=fuller -1; git log --format=reference -2
    commit d539eab3adfc1b7f0bee67caf593b7de8070e3c2
    Author: Ada <ada@example.com>

        rename b

    commit e33ad50c3cf63db1ae88eeb3e5cef979fdf3934f
    Merge: abe2046 8d13166
    Author: Ada <ada@example.com>

        merge topic
    commit d539eab3adfc1b7f0bee67caf593b7de8070e3c2
    Author: Ada <ada@example.com>
    Commit: Grace <grace@example.com>

        rename b
    commit d539eab3adfc1b7f0bee67caf593b7de8070e3c2
    Author:     Ada <ada@example.com>
    AuthorDate: Tue Nov 14 23:27:20 2023 +0100
    Commit:     Grace <grace@example.com>
    CommitDate: Tue Nov 14 23:27:20 2023 +0100

        rename b
    d539eab (rename b, 2023-11-14)
    e33ad50 (merge topic, 2023-11-14)
    $ git log --format=raw -1 HEAD~1
    commit e33ad50c3cf63db1ae88eeb3e5cef979fdf3934f
    tree 6287d7a1502f7fd38d9ce004cac18648386d79d8
    parent abe20466a47562a32183a11a8bea01254e299273
    parent 8d13166267a3bfeb8260858612c6604b977be535
    author Ada <ada@example.com> 1700000720 +0100
    committer Grace <grace@example.com> 1700000720 +0100

        merge topic
    $ git log --format=email -1 HEAD~4
    From e8d3d600cb5b38a573b5d58cb33504215a4c5f50 Mon Sep 17 00:00:00 2001
    From: Ada <ada@example.com>
    Date: Tue, 14 Nov 2023 23:16:20 +0100
    Subject: [PATCH] add a
    $ git log --format=mboxrd -1 v1
    From 7c6228aaeb57504768c19bfb5494fc18016016da Mon Sep 17 00:00:00 2001
    From: Zoe <zoe@example.com>
    Date: Tue, 14 Nov 2023 23:17:20 +0100
    Subject: [PATCH] change a

    With a body.\n\nReviewed-by: Bob <bob@example.com>
    $ git log --format='%H %T %P%n%an %ae %al %ad%n%cn <%ce> %cd %ct%n%d %D%n%S %m %e' -1 v1
    7c6228aaeb57504768c19bfb5494fc18016016da 9d3d025fff2e43c6a7b837056632b436c8e31dfe e8d3d600cb5b38a573b5d58cb33504215a4c5f50
    Zoe zoe@example.com zoe Tue Nov 14 23:17:20 2023 +0100
    Grace <grace@example.com> Tue Nov 14 23:17:20 2023 +0100 1700000240
     (tag: v2, tag: v1) tag: v2, tag: v1
    v1 > 
    $ git log --format='%<(10,trunc)%s|%>(12)%an|%<|(40)%h|%><(9)%ar|' --date=short
    rename b  |         Ada|d539eab         |18 minutes ago|
    merge to..|         Ada|e33ad50         |20 minutes ago|
    main goe..|         Ada|abe2046         |21 minutes ago|
    topic: a..|         Ada|8d13166         |23 minutes ago|
    change a  |         Zoe|7c6228a         |28 minutes ago|
    add a     |         Ada|e8d3d60         |29 minutes ago|
    $ git log --format='%C(red)%h%Creset %C(auto)%d' --color -3
    \e[31md539eab\e[m \e[m\e[33m (\e[m\e[1;36mHEAD\e[m\e[33m -> \e[m\e[1;32mmain\e[m\e[33m)\e[m
    \e[31me33ad50\e[m \e[m
    \e[31mabe2046\e[m \e[m
    $ git log --format='%(trailers:key=Reviewed-by,valueonly)%w(20,2,4)%b' v1
      With a
        body.\n\nReviewed-by:
        Bob
        <bob@example.com>
    $ git log --format='%(describe) %(decorate:prefix=<,suffix=>)' -3
    v2-4-gd539eab <HEAD -> main>
    v2-3-ge33ad50 
    v2-1-gabe2046 
    $ git log --date=iso -1 --format=%ad; git log --date=iso-strict -1 --format=%ad; git log --date=rfc -1 --format=%ad; git log --date=unix -1 --format=%ad; git log --date=raw -1 --format=%ad; git log --date=format:%Y/%j -1 --format=%ad; git log --date=relative -1 --format=%ad; git log --date=human -1 --format=%ad; git log --date=iso-local -1 --format=%ad
    2023-11-14 23:27:20 +0100
    2023-11-14T23:27:20+01:00
    Tue, 14 Nov 2023 23:27:20 +0100
    1700000840
    1700000840 +0100
    2023/318
    28 minutes ago
    29 minutes ago
    2023-11-14 22:27:20 +0000

## Choosing commits

    $ git log --oneline v1..main; git log --oneline main ^topic; git log --oneline --left-right v2...topic
    > 8d13166 topic: add b
    d539eab rename b
    e33ad50 merge topic
    abe2046 main goes on
    8d13166 topic: add b
    d539eab rename b
    e33ad50 merge topic
    abe2046 main goes on
    > 8d13166 topic: add b
    $ git log --oneline --author=Zoe; git log --oneline --grep=topic -i; git log --oneline --grep=topic --invert-grep; git log --oneline --committer=Grace -1
    7c6228a change a
    e33ad50 merge topic
    8d13166 topic: add b
    d539eab rename b
    abe2046 main goes on
    7c6228a change a
    e8d3d60 add a
    d539eab rename b
    $ git log --oneline --grep=add --grep=merge --all-match; git log --oneline -E --grep='a|b$' -2
    d539eab rename b
    abe2046 main goes on
    $ git log --oneline --since='2023-11-14 22:20:00 +0000'; git log --oneline --until=1700000100
    d539eab rename b
    e33ad50 merge topic
    abe2046 main goes on
    8d13166 topic: add b
    $ git log --oneline -- lib; git log --oneline --follow -- lib/c; git log --oneline --full-history --simplify-merges -- a
    d539eab rename b
    8d13166 topic: add b
    d539eab rename b
    8d13166 topic: add b
    abe2046 main goes on
    7c6228a change a
    e8d3d60 add a
    $ git log --oneline --full-history --parents -- lib/b; git log --oneline --dense --boundary v1..topic
    d539eab e33ad50 rename b
    e33ad50 8d13166 merge topic
    8d13166 topic: add b
    8d13166 topic: add b
    - 7c6228a change a
    $ git log --oneline -S11; git log --oneline -G'^1' -- lib; git log --oneline --diff-filter=R
    d539eab rename b
    d539eab rename b
    8d13166 topic: add b
    d539eab rename b
    $ git log -L1,2:a --oneline
    7c6228a change a
    diff --git a/a b/a
    index d00491f..1191247 100644
    --- a/a
    +++ b/a
    @@ -1,1 +1,2 @@
     1
    +2
    e8d3d60 add a
    diff --git a/a b/a
    new file mode 100644
    index 0000000..d00491f
    --- /dev/null
    +++ b/a
    @@ -0,0 +1,1 @@
    +1
    $ git log --oneline --cherry-mark main...topic; git log --oneline --ancestry-path v1..main -2
    + d539eab rename b
    + e33ad50 merge topic
    + abe2046 main goes on
    d539eab rename b
    e33ad50 merge topic
    $ git log --oneline --min-parents=2; git log --oneline --max-parents=0; git log --oneline --branches=top*; git log --oneline --tags --no-walk
    e33ad50 merge topic
    e8d3d60 add a
    8d13166 topic: add b
    7c6228a change a
    e8d3d60 add a
    7c6228a change a
    $ git log nowhere; git log --oneline nowhere.. 
    fatal: ambiguous argument 'nowhere': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    fatal: ambiguous argument 'nowhere..': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]
    $ git log --oneline -- not/there

## With changes

    $ git log -p -1; git log --stat --oneline -2; git log --name-status --format=%s -3 -m
    commit d539eab3adfc1b7f0bee67caf593b7de8070e3c2
    Author: Ada <ada@example.com>
    Date:   Tue Nov 14 23:27:20 2023 +0100

        rename b

    diff --git a/lib/b b/lib/c
    similarity index 87%
    rename from lib/b
    rename to lib/c
    index f00c965..3bb459b 100644
    --- a/lib/b
    +++ b/lib/c
    @@ -8,3 +8,4 @@
     8
     9
     10
    +11
    d539eab rename b
     lib/{b => c} | 1 +
     1 file changed, 1 insertion(+)
    e33ad50 merge topic
    rename b

    R087	lib/b	lib/c
    merge topic

    A	lib/b
    merge topic

    M	a
    main goes on

    M	a
    $ git log --raw --abbrev=8 --format=%h -2; git log --cc --oneline -2; git log -c --oneline -1 HEAD~1
    d539eab3

    :100644 100644 f00c965d 3bb459b8 R087	lib/b	lib/c
    e33ad50c
    d539eab rename b
    diff --git a/lib/b b/lib/c
    similarity index 87%
    rename from lib/b
    rename to lib/c
    index f00c965..3bb459b 100644
    --- a/lib/b
    +++ b/lib/c
    @@ -8,3 +8,4 @@
     8
     9
     10
    +11
    e33ad50 merge topic

    e33ad50 merge topic
    $ git log --shortstat --oneline -3; git log --patch-with-stat --oneline -1; git log --no-patch -1 --oneline
    d539eab rename b
     1 file changed, 1 insertion(+)
    e33ad50 merge topic
    abe2046 main goes on
     1 file changed, 1 insertion(+)
    d539eab rename b
     lib/{b => c} | 1 +
     1 file changed, 1 insertion(+)

    diff --git a/lib/b b/lib/c
    similarity index 87%
    rename from lib/b
    rename to lib/c
    index f00c965..3bb459b 100644
    --- a/lib/b
    +++ b/lib/c
    @@ -8,3 +8,4 @@
     8
     9
     10
    +11
    d539eab rename b
    $ git show v2; git show main:a; git show HEAD:lib; git show --oneline --stat v1 topic
    tag v2
    Tagger: Grace <grace@example.com>
    Date:   Tue Nov 14 23:19:20 2023 +0100

    second release

    commit 7c6228aaeb57504768c19bfb5494fc18016016da
    Author: Zoe <zoe@example.com>
    Date:   Tue Nov 14 23:17:20 2023 +0100

        change a
        
        With a body.\n\nReviewed-by: Bob <bob@example.com>

    diff --git a/a b/a
    index d00491f..1191247 100644
    --- a/a
    +++ b/a
    @@ -1 +1,2 @@
     1
    +2
    1
    2
    3
    tree HEAD:lib

    c
    7c6228a change a
     a | 1 +
     1 file changed, 1 insertion(+)
    8d13166 topic: add b
     lib/b | 10 ++++++++++
     1 file changed, 10 insertions(+)
    $ git whatchanged -1; git show -s --format=%B v1
    change a

    With a body.\n\nReviewed-by: Bob <bob@example.com>

    'git whatchanged' will be removed soon.

    hint: You can replace 'git whatchanged <opts>' with:
    hint:	git log <opts> --raw --no-merges
    hint: Or make an alias:
    hint:	git config set --global alias.whatchanged 'log --raw --no-merges'

    If you need a replacement:

    - Read https://git-scm.com/docs/BreakingChanges.html.

    - Check what others on the mailing list suggest as a replacement:
      https://lore.kernel.org/git/?q=git%20whatchanged

    - Send an email to <git@vger.kernel.org> asking for help, only if
      suggestions by others do not work for you.

    fatal: refusing to run without --i-still-use-this

## Summaries

    $ git shortlog; git shortlog -sn HEAD; git shortlog -sne --group=committer HEAD; git shortlog -w20,1,3 HEAD
         5	Ada
         1	Zoe
         6	Grace <grace@example.com>
    Ada (5):
     add a
     topic: add b
     main goes on
     merge topic
     rename b

    Zoe (1):
     change a
    $ git log --format='%aN %aE' | sort
    Ada ada@example.com
    Ada ada@example.com
    Ada ada@example.com
    Ada ada@example.com
    Ada ada@example.com
    Zoe zoe@example.com
    $ echo 'Ada Lovelace <ada@lovelace.org> <ada@example.com>' > .mailmap && git shortlog -se HEAD; git log -1 --format='%an %aN <%aE>'; git check-mailmap 'x <ada@example.com>'
         5	Ada Lovelace <ada@lovelace.org>
         1	Zoe <zoe@example.com>
    Ada Ada Lovelace <ada@lovelace.org>
    Ada Lovelace <ada@lovelace.org>
    $ git rev-list --count HEAD; git rev-list --all --count --left-right main...topic; git rev-list HEAD --max-count=2 --timestamp; git rev-list --objects v1 
    6
    3	0
    1700000840 d539eab3adfc1b7f0bee67caf593b7de8070e3c2
    1700000720 e33ad50c3cf63db1ae88eeb3e5cef979fdf3934f
    7c6228aaeb57504768c19bfb5494fc18016016da
    e8d3d600cb5b38a573b5d58cb33504215a4c5f50
    9d3d025fff2e43c6a7b837056632b436c8e31dfe 
    1191247b6d9a206f6ba3d8ac79e26d041dd86941 a
    2ce1eef76631e82282e0f7f0cf9e6f3e9a4a0b1e 
    d00491fd7e5bb6fa28c517a0bb32b8b506539d4d a
    $ git rev-list --disk-usage --objects v1 | wc; git rev-list --parents -2 HEAD; git rev-list --children v1; git rev-list --header -1 v1 | nul
    1
    d539eab3adfc1b7f0bee67caf593b7de8070e3c2 e33ad50c3cf63db1ae88eeb3e5cef979fdf3934f
    e33ad50c3cf63db1ae88eeb3e5cef979fdf3934f abe20466a47562a32183a11a8bea01254e299273 8d13166267a3bfeb8260858612c6604b977be535
    7c6228aaeb57504768c19bfb5494fc18016016da
    e8d3d600cb5b38a573b5d58cb33504215a4c5f50 7c6228aaeb57504768c19bfb5494fc18016016da
    7c6228aaeb57504768c19bfb5494fc18016016da
    tree 9d3d025fff2e43c6a7b837056632b436c8e31dfe
    parent e8d3d600cb5b38a573b5d58cb33504215a4c5f50
    author Zoe <zoe@example.com> 1700000240 +0100
    committer Grace <grace@example.com> 1700000240 +0100

        change a
        
        With a body.\n\nReviewed-by: Bob <bob@example.com>
