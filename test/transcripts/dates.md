# Dates, names and formats

    $ git init -q -b main; echo a > a; git add a; GIT_AUTHOR_DATE='Thu, 07 Apr 2005 22:13:13 +0200' GIT_COMMITTER_DATE='2005-04-08T10:00:00-0330' git commit -qm one; GIT_AUTHOR_DATE='2010-02-28 23:59:59.123' git commit -q --allow-empty -m bad; GIT_AUTHOR_DATE='1112911993 -0700' git commit -q --allow-empty -m two; GIT_AUTHOR_DATE='Apr 7 2024 3:04pm' git commit -q --allow-empty -m three; GIT_AUTHOR_DATE='4/5/2006 12:00' git commit -q --allow-empty -m four; git commit -q --allow-empty --date='3 weeks ago' -m five; git commit -q --allow-empty --date='2020.01.02 3:04:05 EST' -m six; git log --format='%ad | %cd | %s'
    Thu Jan 2 03:04:05 2020 -0500 | Tue Nov 14 23:22:20 2023 +0100 | six
    Tue Oct 24 22:21:20 2023 +0000 | Tue Nov 14 23:21:20 2023 +0100 | five
    Wed Apr 5 12:00:00 2006 +0000 | Tue Nov 14 23:20:20 2023 +0100 | four
    Sun Apr 7 15:04:00 2024 +0000 | Tue Nov 14 23:19:20 2023 +0100 | three
    Thu Apr 7 15:13:13 2005 -0700 | Tue Nov 14 23:18:20 2023 +0100 | two
    Sun Feb 28 23:59:59 2010 +0000 | Tue Nov 14 23:17:20 2023 +0100 | bad
    Thu Apr 7 22:13:13 2005 +0200 | Fri Apr 8 10:00:00 2005 -0330 | one

    $ git log --date=iso --format=%ad; git log --date=iso-strict --format=%ad -2; git log --date=iso-local --format=%ad -2; git log --date=rfc2822 --format=%ad -2; git log --date=short --format=%ad -2; git log --date=raw --format=%ad -2; git log --date=unix --format=%ad -2; git log --date=human --format=%ad; git log --date=human-local --format=%ad; git log --date=relative --format=%ad; git log '--date=format:%Y/%m/%d %H:%M:%S %z %Z %a %A %b %B %j %U %u %y %e %I %p %%' --format=%ad -3; git log '--date=format-local:%c | %x | %X | %s' --format=%ad -3; git log --date=nonsense -1; git log --date=default-local -1 --format=%ad
    2020-01-02 03:04:05 -0500
    2023-10-24 22:21:20 +0000
    2006-04-05 12:00:00 +0000
    2024-04-07 15:04:00 +0000
    2005-04-07 15:13:13 -0700
    2010-02-28 23:59:59 +0000
    2005-04-07 22:13:13 +0200
    2020-01-02T03:04:05-05:00
    2023-10-24T22:21:20Z
    2020-01-02 08:04:05 +0000
    2023-10-24 22:21:20 +0000
    Thu, 2 Jan 2020 03:04:05 -0500
    Tue, 24 Oct 2023 22:21:20 +0000
    2020-01-02
    2023-10-24
    1577952245 -0500
    1698186080 +0000
    1577952245
    1698186080
    Jan 2 2020
    Tue Oct 24 22:21
    Apr 5 2006
    Apr 7 2024
    Apr 7 2005
    Feb 28 2010
    Apr 7 2005
    Jan 2 2020
    Tue Oct 24 22:21
    Apr 5 2006
    Apr 7 2024
    Apr 7 2005
    Feb 28 2010
    Apr 7 2005
    3 years, 10 months ago
    3 weeks ago
    18 years ago
    in the future
    19 years ago
    14 years ago
    19 years ago
    2020/01/02 03:04:05 -0500  Thu Thursday Jan January 002 00 4 20  2 03 AM %
    2023/10/24 22:21:20 +0000  Tue Tuesday Oct October 297 43 2 23 24 10 PM %
    2006/04/05 12:00:00 +0000  Wed Wednesday Apr April 095 14 3 06  5 12 PM %
    Thu Jan  2 08:04:05 2020 | 01/02/20 | 08:04:05 | 1577952245
    Tue Oct 24 22:21:20 2023 | 10/24/23 | 22:21:20 | 1698186080
    Wed Apr  5 12:00:00 2006 | 04/05/06 | 12:00:00 | 1144238400
    Thu Jan 2 08:04:05 2020
    fatal: unknown date format nonsense

    $ TZ=America/New_York git log --date=local --format=%ad; TZ=Europe/Berlin git log '--date=format-local:%F %T %z' --format=%ad; TZ=Asia/Kolkata git log --date=iso-local --format=%ad -3; TZ='XYZ+3:30' git log --date=iso-local --format=%ad -1; TZ=Nowhere/AtAll git log --date=iso-local --format=%ad -1; TZ=CET-1CEST git log --date=iso-local --format=%ad
    Thu Jan 2 03:04:05 2020
    Tue Oct 24 18:21:20 2023
    Wed Apr 5 08:00:00 2006
    Sun Apr 7 11:04:00 2024
    Thu Apr 7 18:13:13 2005
    Sun Feb 28 18:59:59 2010
    Thu Apr 7 16:13:13 2005
    2020-01-02 09:04:05 +0100
    2023-10-25 00:21:20 +0200
    2006-04-05 14:00:00 +0200
    2024-04-07 17:04:00 +0200
    2005-04-08 00:13:13 +0200
    2010-03-01 00:59:59 +0100
    2005-04-07 22:13:13 +0200
    2020-01-02 13:34:05 +0530
    2023-10-25 03:51:20 +0530
    2006-04-05 17:30:00 +0530
    2020-01-02 04:34:05 -0330
    2020-01-02 08:04:05 +0000
    2020-01-02 09:04:05 +0100
    2023-10-25 00:21:20 +0200
    2006-04-05 14:00:00 +0200
    2024-04-07 17:04:00 +0200
    2005-04-08 00:13:13 +0200
    2010-03-01 00:59:59 +0100
    2005-04-07 22:13:13 +0200

    $ git log --since=2006-01-01 --until=2021-01-01 --format=%s; git log --since='10 years ago' --format=%s; git log --since-as-filter='2 days ago' --format=%s; git log --after=1.day.ago --format=%s; git rev-parse --since=2020-01-01 --until='jan 5 2021' --after='2021-06-07T08:09:10Z'; git rev-parse '--since=yesterday noon' '--since=last friday' '--since=tea' '--since=3 months 2 days ago' '--since=never' '--since=now' '--since=midnight' '--since=12/25/2019' '--since=25.12.2019' '--since=5pm' '--since=last month'
    six
    five
    four
    three
    two
    bad
    six
    five
    four
    three
    two
    bad
    six
    five
    four
    three
    two
    bad
    --max-age=1577918900
    --min-age=1609886900
    --max-age=1623053350
    --max-age=1699876800
    --max-age=1699656560
    --max-age=1699981200
    --max-age=1691880560
    --max-age=0
    --max-age=1700002160
    --max-age=1699920000
    --max-age=1577314160
    --max-age=1577314160
    --max-age=1699981200
    --max-age=1697323760

    $ git log --format='%h %H %t %T %p %P' -1; git log --format='%an %aN %ae %aE %al %aL %ad %aD %ar %at %ai %aI %as %ah' -1; git log --format='%cn %cN %ce %cE %cl %cL %cd %cD %cr %ct %ci %cI %cs %ch' -1; git log --format='%d|%D|%e|%s|%f|%b|%B|%N|%m|%n%%%x41' -2; git log --format='%<(10)%s|%>(10)%s|%><(11)%s|%<(4,trunc)%s|%<(5,ltrunc)xx%s|%<(6,mtrunc)abc%s|%>>(8)%s|%<|(20)%s|%w(20,2,4)%s and more words here to wrap around' -2; git log --format='%C(red)%h%Creset %C(auto)%d %Cgreen%s%C(reset)' --color=always -1; git log '--format=%(describe)%(describe:tags=true)%(trailers:key=X)%(decorate:prefix=<,suffix=>,separator=;,tag=T:)' -1; git log --format=%G?%GS%GK%GF%GP%GT%GG -1
    f7d0fea f7d0feaf096aa9260198503da1a156aecc481319 aaff749 aaff74984cccd156a469afa7d9ab10e4777beb24 c110786 c110786df42ee99546e6c3c768fa9db2400f1007
    Ada Ada ada@example.com ada@example.com ada ada Thu Jan 2 03:04:05 2020 -0500 Thu, 2 Jan 2020 03:04:05 -0500 3 years, 10 months ago 1577952245 2020-01-02 03:04:05 -0500 2020-01-02T03:04:05-05:00 2020-01-02 Jan 2 2020
    Grace Grace grace@example.com grace@example.com grace grace Tue Nov 14 23:22:20 2023 +0100 Tue, 14 Nov 2023 23:22:20 +0100 30 minutes ago 1700000540 2023-11-14 23:22:20 +0100 2023-11-14T23:22:20+01:00 2023-11-14 30 minutes ago
     (HEAD -> main)|HEAD -> main||six|six||six
    ||>|
    %A
    |||five|five||five
    ||>|
    %A
    six       |       six|    six    |six |xxsix  |abcsix   |     six|six|  six and more words
        here to wrap
        around
    five      |      five|   five    |five|xxfive |abcfive  |    five|five|  five and more
        words here to
        wrap around
    \e[31mf7d0fea\e[m \e[m\e[33m (\e[m\e[1;36mHEAD\e[m\e[33m -> \e[m\e[1;32mmain\e[m\e[33m)\e[m \e[32msix\e[m
    <HEAD -> main>
    Nundefined

    $ git log --oneline -1; git log --pretty=short -1; git log --pretty=full -1; git log --pretty=fuller -1; git log --pretty=reference -2; git log --pretty=raw -1; git log --pretty=email -1; git log --pretty=mboxrd -1; git config set pretty.mine '%h - %s'; git log --pretty=mine -1; git config set pretty.loop loop; git log --pretty=loop -1; git log --pretty=nonsense -1; git log --abbrev-commit --abbrev=5 -1 --pretty=medium; git log --format=tformat:%s -2; git log --format=format:%s -2; git log --encoding=latin1 -1 --format=%s; git log --expand-tabs=4 -1; git log --no-abbrev-commit --oneline -1; git config set log.date iso; git config set format.pretty fuller; git log -1; git show -s
    f7d0fea six
    commit f7d0feaf096aa9260198503da1a156aecc481319
    Author: Ada <ada@example.com>

        six
    commit f7d0feaf096aa9260198503da1a156aecc481319
    Author: Ada <ada@example.com>
    Commit: Grace <grace@example.com>

        six
    commit f7d0feaf096aa9260198503da1a156aecc481319
    Author:     Ada <ada@example.com>
    AuthorDate: Thu Jan 2 03:04:05 2020 -0500
    Commit:     Grace <grace@example.com>
    CommitDate: Tue Nov 14 23:22:20 2023 +0100

        six
    f7d0fea (six, 2020-01-02)
    c110786 (five, 2023-10-24)
    commit f7d0feaf096aa9260198503da1a156aecc481319
    tree aaff74984cccd156a469afa7d9ab10e4777beb24
    parent c110786df42ee99546e6c3c768fa9db2400f1007
    author Ada <ada@example.com> 1577952245 -0500
    committer Grace <grace@example.com> 1700000540 +0100

        six
    From f7d0feaf096aa9260198503da1a156aecc481319 Mon Sep 17 00:00:00 2001
    From: Ada <ada@example.com>
    Date: Thu, 2 Jan 2020 03:04:05 -0500
    Subject: [PATCH] six

    From f7d0feaf096aa9260198503da1a156aecc481319 Mon Sep 17 00:00:00 2001
    From: Ada <ada@example.com>
    Date: Thu, 2 Jan 2020 03:04:05 -0500
    Subject: [PATCH] six

    f7d0fea - six
    commit f7d0f
    Author: Ada <ada@example.com>
    Date:   Thu Jan 2 03:04:05 2020 -0500

        six
    six
    five
    six
    fivesix
    commit f7d0feaf096aa9260198503da1a156aecc481319
    Author: Ada <ada@example.com>
    Date:   Thu Jan 2 03:04:05 2020 -0500

        six
    f7d0fea six
    commit f7d0feaf096aa9260198503da1a156aecc481319
    Author:     Ada <ada@example.com>
    AuthorDate: 2020-01-02 03:04:05 -0500
    Commit:     Grace <grace@example.com>
    CommitDate: 2023-11-14 23:22:20 +0100

        six
    commit f7d0feaf096aa9260198503da1a156aecc481319
    Author:     Ada <ada@example.com>
    AuthorDate: 2020-01-02 03:04:05 -0500
    Commit:     Grace <grace@example.com>
    CommitDate: 2023-11-14 23:22:20 +0100

        six
    fatal: invalid --pretty format: 'loop' references an alias which points to itself
    fatal: invalid --pretty format: nonsense

    $ git tag v1 HEAD~3; git tag -a -m 'the tag' v2 HEAD~1; git branch other HEAD~2; git branch -u main other; git for-each-ref --format='%(refname) %(refname:short) %(refname:lstrip=2) %(refname:rstrip=-2) %(objecttype) %(objectname:short) %(*objectname:short=4) %(*objecttype)'; git for-each-ref --format='%(upstream) %(upstream:short) %(upstream:track) %(upstream:track,nobracket) %(upstream:trackshort) %(upstream:remotename) %(push) %(HEAD) %(symref) %(worktreepath)' refs/heads; git for-each-ref --format='%(authorname) %(authoremail:trim) %(authoremail:localpart) %(authordate:short) %(committerdate:unix) %(taggername) %(taggerdate:raw) %(creator) %(creatordate:iso)'; git for-each-ref --format='%(subject) %(subject:sanitize) %(contents:size) %(contents:subject) %(contents:body) %(contents:lines=1) %(numparent) %(tree:short) %(parent:short) %(deltabase)' refs/tags; git for-each-ref --format='%(if)%(taggername)%(then)T%(else)-%(end) %(if:equals=v1)%(refname:short)%(then)one%(end) %(if:notequals=v1)%(refname:short)%(then)not one%(end) %(align:12,right)%(refname:short)%(end)| %(align:width=12,position=middle)%(refname:short)%(end)| %(color:red)x%(color:reset) %(ahead-behind:main) %(is-base:main) %(describe) %(raw:size)'
    branch 'other' set up to track 'main'.
    refs/heads/main main main refs/heads commit f7d0fea  
    refs/heads/other other other refs/heads commit 729208c  
    refs/tags/v1 v1 v1 refs/tags commit 58b89f0  
    refs/tags/v2 v2 v2 refs/tags tag c1554bd c110 commit
           *  /w
    refs/heads/main main [behind 2] behind 2 < .     
    Ada ada@example.com ada 2020-01-02 1700000540   Grace <grace@example.com> 1700000540 +0100 2023-11-14 23:22:20 +0100
    Ada ada@example.com ada 2006-04-05 1700000420   Grace <grace@example.com> 1700000420 +0100 2023-11-14 23:20:20 +0100
    Ada ada@example.com ada 2024-04-07 1700000360   Grace <grace@example.com> 1700000360 +0100 2023-11-14 23:19:20 +0100
         Grace 1700004140 +0100 Grace <grace@example.com> 1700004140 +0100 2023-11-15 00:22:20 +0100
    three three 6 three  three 1 aaff749 c285f76 0000000000000000000000000000000000000000
    the tag the-tag 8 the tag  the tag    0000000000000000000000000000000000000000
    -  not one         main|     main    | x 0 0 (main) v2-1-gf7d0fea 198
    -  not one        other|    other    | x 0 2   199
    - one            v1|      v1     | x 0 3   200
    T  not one           v2|      v2     | x 0 1  v2 126

    $ git for-each-ref --sort=-refname --format='%(refname)'; git for-each-ref --sort=creatordate --sort=-version:refname --format='%(refname)' --count=2; git for-each-ref --contains HEAD~2 --format='%(refname)'; git for-each-ref --no-contains HEAD~2 --format='%(refname)'; git for-each-ref --merged v2 --format='%(refname)'; git for-each-ref --no-merged v2 --format='%(refname)'; git for-each-ref --points-at HEAD --format='%(refname)'; git for-each-ref --exclude=refs/tags --format='%(refname)'; git for-each-ref --ignore-case --sort=refname 'refs/TAGS/*'; git for-each-ref --format='%(nonsense)'; git for-each-ref --format='%(if)x'; git for-each-ref --shell --format='%(refname) %(subject)' refs/tags; git for-each-ref --perl --format='%(refname)' refs/tags; git for-each-ref --tcl --format='%(refname)' refs/tags; git for-each-ref --omit-empty --format='%(taggername)'; git for-each-ref --start-after=refs/heads/main --format='%(refname)'
    refs/tags/v2
    refs/tags/v1
    refs/heads/other
    refs/heads/main
    refs/tags/v2
    refs/tags/v1
    refs/heads/main
    refs/heads/other
    refs/tags/v2
    refs/tags/v1
    refs/heads/other
    refs/tags/v1
    refs/tags/v2
    refs/heads/main
    refs/heads/main
    refs/heads/main
    refs/heads/other
    58b89f0d296c7ab2705600f5828fa4467cf23640 commit	refs/tags/v1
    c1554bde3504aab2dfaf77834d97af5a9ae58552 tag	refs/tags/v2
    'refs/tags/v1' 'three'
    'refs/tags/v2' 'the tag'
    'refs/tags/v1'
    'refs/tags/v2'
    "refs/tags/v1"
    "refs/tags/v2"
    Grace
    refs/heads/other
    refs/tags/v1
    refs/tags/v2
    fatal: unknown field name: nonsense
    fatal: format: %(end) atom missing
