# Patches

    $ git init -q -b main && seq 9 > n && printf 'a\0b' > bin && git add . && git commit -qm base
    $ git checkout -q -b topic && seq 2 9 > n && echo new > new && git add . && git commit -qm "drop the first line" -m "Because it was wrong." && git mv n numbers && printf 'a\0c' > bin && chmod +x new && git commit -qam "rename, change a binary file and a mode" && git rm -q new && echo tail >> numbers && git commit -qam "Third: ünïcode subject that is quite long so that it has to be folded somewhere in the header"

## Writing

    $ git format-patch main; cat 0001-drop-the-first-line.patch; cat 0002*; cat 0003*
    0001-drop-the-first-line.patch
    0002-rename-change-a-binary-file-and-a-mode.patch
    0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    From 6d63ec171a26ce1c2cf64fa1cf74c4ab6fb8934e Mon Sep 17 00:00:00 2001
    From: Ada <ada@example.com>
    Date: Tue, 14 Nov 2023 23:19:20 +0100
    Subject: [PATCH 1/3] drop the first line

    Because it was wrong.
    ---
     n   | 1 -
     new | 1 +
     2 files changed, 1 insertion(+), 1 deletion(-)
     create mode 100644 new

    diff --git a/n b/n
    index 0719398..5617de6 100644
    --- a/n
    +++ b/n
    @@ -1,4 +1,3 @@
    -1
     2
     3
     4
    diff --git a/new b/new
    new file mode 100644
    index 0000000..3e75765
    --- /dev/null
    +++ b/new
    @@ -0,0 +1 @@
    +new
    -- 
    VERSION

    From ad9d2ddce1c4d02cab4afc8439197a95fd32103d Mon Sep 17 00:00:00 2001
    From: Ada <ada@example.com>
    Date: Tue, 14 Nov 2023 23:21:20 +0100
    Subject: [PATCH 2/3] rename, change a binary file and a mode

    ---
     bin          | Bin 3 -> 3 bytes
     new          |   0
     n => numbers |   0
     3 files changed, 0 insertions(+), 0 deletions(-)
     mode change 100644 => 100755 new
     rename n => numbers (100%)

    diff --git a/bin b/bin
    index 20b5be91886d0b6f26dc98a225c0dac05fe2c86e..88f37001cec36655decf891d4244853aaa51a00a 100644
    GIT binary patch
    literal 3
    KcmYdfNCp4_i2%g_

    literal 3
    KcmYdfNCE%>hycU@

    diff --git a/new b/new
    old mode 100644
    new mode 100755
    diff --git a/n b/numbers
    similarity index 100%
    rename from n
    rename to numbers
    -- 
    VERSION

    From a5048b196937341a945dddc4c67974a1595b6b43 Mon Sep 17 00:00:00 2001
    From: Ada <ada@example.com>
    Date: Tue, 14 Nov 2023 23:23:20 +0100
    Subject: [PATCH 3/3] =?UTF-8?q?Third:=20=C3=BCn=C3=AFcode=20subject=20that?=
     =?UTF-8?q?=20is=20quite=20long=20so=20that=20it=20has=20to=20be=20folded?=
     =?UTF-8?q?=20somewhere=20in=20the=20header?=
    MIME-Version: 1.0
    Content-Type: text/plain; charset=UTF-8
    Content-Transfer-Encoding: 8bit

    ---
     new     | 1 -
     numbers | 1 +
     2 files changed, 1 insertion(+), 1 deletion(-)
     delete mode 100755 new

    diff --git a/new b/new
    deleted file mode 100755
    index 3e75765..0000000
    --- a/new
    +++ /dev/null
    @@ -1 +0,0 @@
    -new
    diff --git a/numbers b/numbers
    index 5617de6..08a7339 100644
    --- a/numbers
    +++ b/numbers
    @@ -6,3 +6,4 @@
     7
     8
     9
    +tail
    -- 
    VERSION
    $ git format-patch --stdout -1 --no-stat --signature=mine --subject-prefix='PATCH v2' --to=a@example.com --cc=b@example.com --in-reply-to=x@y --from='Me <me@example.com>'
    From a5048b196937341a945dddc4c67974a1595b6b43 Mon Sep 17 00:00:00 2001
    In-Reply-To: <x@y>
    References: <x@y>
    From: Me <me@example.com>
    Date: Tue, 14 Nov 2023 23:23:20 +0100
    Subject: [PATCH v2] =?UTF-8?q?Third:=20=C3=BCn=C3=AFcode=20subject=20that?=
     =?UTF-8?q?=20is=20quite=20long=20so=20that=20it=20has=20to=20be=20folded?=
     =?UTF-8?q?=20somewhere=20in=20the=20header?=
    MIME-Version: 1.0
    Content-Type: text/plain; charset=UTF-8
    Content-Transfer-Encoding: 8bit
    To: a@example.com
    Cc: b@example.com

    From: Ada <ada@example.com>


    diff --git a/new b/new
    deleted file mode 100755
    index 3e75765..0000000
    --- a/new
    +++ /dev/null
    @@ -1 +0,0 @@
    -new
    diff --git a/numbers b/numbers
    index 5617de6..08a7339 100644
    --- a/numbers
    +++ b/numbers
    @@ -6,3 +6,4 @@
     7
     8
     9
    +tail
    -- 
    mine
    $ git format-patch -o out --cover-letter -n -v3 --thread -s main; cat out/v3-0000*; git format-patch --numbered-files -o out2 --base=main -2; ls out2; git format-patch --attach --stdout -1
    out/v3-0000-cover-letter.patch
    out/v3-0001-drop-the-first-line.patch
    out/v3-0002-rename-change-a-binary-file-and-a-mode.patch
    out/v3-0003-Third-n-code-subject-that-is-quite-long-so-that-i.patch
    From a5048b196937341a945dddc4c67974a1595b6b43 Mon Sep 17 00:00:00 2001
    Message-ID: <cover.NOW.git.grace@example.com>
    From: Grace <grace@example.com>
    Date: Tue, 14 Nov 2023 23:26:20 +0100
    Subject: [PATCH v3 0/3] *** SUBJECT HERE ***
    MIME-Version: 1.0
    Content-Type: text/plain; charset=UTF-8
    Content-Transfer-Encoding: 8bit

    *** BLURB HERE ***

    Ada (3):
      drop the first line
      rename, change a binary file and a mode
      Third: ünïcode subject that is quite long so that it has to be folded
        somewhere in the header

     bin          | Bin 3 -> 3 bytes
     n => numbers |   2 +-
     2 files changed, 1 insertion(+), 1 deletion(-)
     rename n => numbers (76%)

    -- 
    VERSION

    out2/1
    out2/2
    1
    2
    From a5048b196937341a945dddc4c67974a1595b6b43 Mon Sep 17 00:00:00 2001
    From: Ada <ada@example.com>
    Date: Tue, 14 Nov 2023 23:23:20 +0100
    Subject: [PATCH] =?UTF-8?q?Third:=20=C3=BCn=C3=AFcode=20subject=20that=20i?=
     =?UTF-8?q?s=20quite=20long=20so=20that=20it=20has=20to=20be=20folded=20so?=
     =?UTF-8?q?mewhere=20in=20the=20header?=
    MIME-Version: 1.0
    Content-Type: multipart/mixed; boundary="------------VERSION"

    This is a multi-part message in MIME format.
    --------------VERSION
    Content-Type: text/plain; charset=UTF-8; format=fixed
    Content-Transfer-Encoding: 8bit

    ---
     new     | 1 -
     numbers | 1 +
     2 files changed, 1 insertion(+), 1 deletion(-)
     delete mode 100755 new


    --------------VERSION
    Content-Type: text/x-patch; name="0001-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch"
    Content-Transfer-Encoding: 8bit
    Content-Disposition: attachment; filename="0001-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch"

    diff --git a/new b/new
    deleted file mode 100755
    index 3e75765..0000000
    --- a/new
    +++ /dev/null
    @@ -1 +0,0 @@
    -new
    diff --git a/numbers b/numbers
    index 5617de6..08a7339 100644
    --- a/numbers
    +++ b/numbers
    @@ -6,3 +6,4 @@
     7
     8
     9
    +tail

    --------------VERSION--
    $ git format-patch --root --stdout main | wc; git format-patch main..main; git format-patch nowhere; git format-patch --range-diff=main..topic~1 --cover-letter -o out3 main..topic; ls out3
    40
    out3/0000-cover-letter.patch
    out3/0001-drop-the-first-line.patch
    out3/0002-rename-change-a-binary-file-and-a-mode.patch
    out3/0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    0000-cover-letter.patch
    0001-drop-the-first-line.patch
    0002-rename-change-a-binary-file-and-a-mode.patch
    0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    fatal: ambiguous argument 'nowhere': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'

## Applying commits

    $ git checkout -q -b applied main && git am 000*; git log --format='%h %an %ad %s%n%b' main..; git diff topic
    Applying: drop the first line
    Applying: rename, change a binary file and a mode
    Applying: Third: ünïcode subject that is quite long so that it has to be folded somewhere in the header
    9514080 Ada Tue Nov 14 23:23:20 2023 +0100 Third: ünïcode subject that is quite long so that it has to be folded somewhere in the header

    235b0cc Ada Tue Nov 14 23:21:20 2023 +0100 rename, change a binary file and a mode

    a7576ab Ada Tue Nov 14 23:19:20 2023 +0100 drop the first line
    Because it was wrong.
    $ git checkout -q -b clash main && seq 5 > n && git commit -qam clash && git am 0001*; git status; git am --show-current-patch=diff; git am --abort; git status -s
    Applying: drop the first line
    On branch clash
    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	0001-drop-the-first-line.patch
    	0002-rename-change-a-binary-file-and-a-mode.patch
    	0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    	out/
    	out2/
    	out3/

    nothing added to commit but untracked files present (use "git add" to track)
    ?? 0001-drop-the-first-line.patch
    ?? 0002-rename-change-a-binary-file-and-a-mode.patch
    ?? 0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    ?? out/
    ?? out2/
    ?? out3/
    fatal: Resolve operation not in progress, we are not resuming.
    fatal: Resolve operation not in progress, we are not resuming.
    $ git am -3 0001*; git status; git diff; seq 2 5 > n; git add n; git am --continue; git log -1 --stat --format=%s; git am --skip; echo nonsense | git am; git am --abort
    Applying: drop the first line
    Using index info to reconstruct a base tree...
    M	n
    Falling back to patching base and 3-way merge...
    Auto-merging n
    No changes -- Patch already applied.
    On branch clash
    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	0001-drop-the-first-line.patch
    	0002-rename-change-a-binary-file-and-a-mode.patch
    	0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    	out/
    	out2/
    	out3/

    nothing added to commit but untracked files present (use "git add" to track)
    drop the first line

     n   | 1 -
     new | 1 +
     2 files changed, 1 insertion(+), 1 deletion(-)
    Patch is empty.
    fatal: Resolve operation not in progress, we are not resuming.
    fatal: Resolve operation not in progress, we are not resuming.
    hint: When you have resolved this problem, run "git am --continue".
    hint: If you prefer to skip this patch, run "git am --skip" instead.
    hint: To record the empty patch as an empty commit, run "git am --allow-empty".
    hint: To restore the original branch and stop patching, run "git am --abort".
    hint: Disable this message with "git config set --global advice.mergeConflict false"
    $ git checkout -q -f -b mbox main && cat 0001* 0002* | git am -s --keep -q; git log --format=%B -2; git am --quit; git mailsplit -o. 0001* 0002*; git mailinfo msg patch < 0003*; cat msg; head -3 < patch
    [PATCH 2/3] rename, change a binary file and a mode

    Signed-off-by: Grace <grace@example.com>

    [PATCH 1/3] drop the first line

    Because it was wrong.

    Signed-off-by: Grace <grace@example.com>

    2
    fatal: Resolve operation not in progress, we are not resuming.
    0003*: no such file
    cat: ENOENT
    patch: no such file
    [1]

## Applying differences

    $ git checkout -q -f main && git apply --stat 0001* && git apply --numstat 0002*; git apply --summary 0001*; git apply --check 0001* && git apply 0001*; git status -s; git apply 0001*; git apply -R 0001*; git status -s
     n   |    1 -
     new |    1 +
     2 files changed, 1 insertion(+), 1 deletion(-)
     n   |    1 -
     new |    1 +
     2 files changed, 1 insertion(+), 1 deletion(-)
    -	-	bin
    0	0	new
    0	0	numbers
    -	-	bin
    0	0	new
    0	0	numbers
     create mode 100644 new
     create mode 100644 new
     M n
    ?? 0001
    ?? 0001-drop-the-first-line.patch
    ?? 0002
    ?? 0002-rename-change-a-binary-file-and-a-mode.patch
    ?? 0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    ?? new
    ?? out/
    ?? out2/
    ?? out3/
    ?? 0001
    ?? 0001-drop-the-first-line.patch
    ?? 0002
    ?? 0002-rename-change-a-binary-file-and-a-mode.patch
    ?? 0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    ?? out/
    ?? out2/
    ?? out3/
    error: patch failed: n:1
    error: n: patch does not apply
    error: new: already exists in working directory
    error: patch failed: n:1
    error: n: patch does not apply
    error: new: already exists in working directory
    error: new: No such file or directory
    error: patch failed: n:1
    error: n: patch does not apply
    $ rm new; git checkout -q n; git apply --index 0001*; git status -s; git reset -q --hard; git apply --cached 0001*; git status -s; git reset -q --hard; seq 3 9 > n; git apply 0001*; git apply --reject 0001*; cat n.rej; git apply -3 0001*; git reset -q --hard; rm -f new n.rej
     M n
    ?? 0001
    ?? 0001-drop-the-first-line.patch
    ?? 0002
    ?? 0002-rename-change-a-binary-file-and-a-mode.patch
    ?? 0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    ?? new
    ?? out/
    ?? out2/
    ?? out3/
    ?? 0001
    ?? 0001-drop-the-first-line.patch
    ?? 0002
    ?? 0002-rename-change-a-binary-file-and-a-mode.patch
    ?? 0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    ?? new
    ?? out/
    ?? out2/
    ?? out3/
    diff a/n b/n	(rejected hunks)
    @@ -1,4 +1,3 @@
    -1
     2
     3
     4
    error: patch failed: n:1
    error: n: patch does not apply
    error: new: already exists in index
    error: patch failed: n:1
    error: n: patch does not apply
    error: new: already exists in index
    error: patch failed: n:1
    error: n: patch does not apply
    error: new: already exists in working directory
    Checking patch n...
    error: while searching for:
    1
    2
    3
    4

    error: patch failed: n:1
    Checking patch new...
    error: new: already exists in working directory
    Applying patch n with 1 reject...
    Rejected hunk #1.
    error: n: does not match index
    Performing three-way merge...
    error: new: does not exist in index
    error: cannot read the current contents of 'new'
    error: new: patch does not apply
    $ git apply --3way 0001*; git reset -q --hard && printf 'x\n1\n2\n3\n4\n5\n6\n7\n8\n9\n' > n && git add n && git apply --3way 0001*; git status -s; git diff; git reset -q --hard
    MM n
    ?? 0001
    ?? 0001-drop-the-first-line.patch
    ?? 0002
    ?? 0002-rename-change-a-binary-file-and-a-mode.patch
    ?? 0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    ?? new
    ?? out/
    ?? out2/
    ?? out3/
    diff --git a/n b/n
    index 8bb5e80..c6ed83a 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,8 @@
    +<<<<<<< ours
     x
     1
    +=======
    +>>>>>>> theirs
     2
     3
     4
    Applied patch to 'n' cleanly.
    Falling back to direct application...
    Applied patch to 'n' cleanly.
    Performing three-way merge...
    Applied patch to 'new' cleanly.
    Applied patch to 'n' with conflicts.
    Falling back to direct application...
    U n
    error: n: does not exist in index
    Performing three-way merge...
    Applied patch to 'new' cleanly.
    $ git apply --directory=sub 0001*; git apply --include=new 0001*; git status -s; rm new; git apply --exclude=new -p1 0001*; git apply -p0 0001*; git apply --unidiff-zero -C1 --recount --verbose 0001*; git checkout n
    ?? 0001
    ?? 0001-drop-the-first-line.patch
    ?? 0002
    ?? 0002-rename-change-a-binary-file-and-a-mode.patch
    ?? 0003-Third-n-code-subject-that-is-quite-long-so-that-it-h.patch
    ?? new
    ?? out/
    ?? out2/
    ?? out3/
    error: sub/n: No such file or directory
    error: new: already exists in working directory
    error: patch failed: n:1
    error: n: patch does not apply
    error: a/n: No such file or directory
    warning: recount: unexpected line: VERSION

    Checking patch n...
    error: while searching for:
    1
    2
    3
    4

    error: patch failed: n:1
    error: n: patch does not apply
    Checking patch new...
    Updated 1 path from the index
    $ git apply <<
    > diff --git a/n b/n
    > --- a/n
    > +++ b/n
    > @@ -1,3 +1,3 @@
    >  1
    > -2
    > +two  
    >  3
    <stdin>:7: trailing whitespace.
    two  
    warning: 1 line adds whitespace errors.
    $ head -3 < n; git checkout -q n; git apply --whitespace=fix <<
    > --- a/n
    > +++ b/n
    > @@ -1,3 +1,4 @@
    >  1
    > +one and a half  
    >  2
    >  3
    1
    two  
    3
    <stdin>:5: trailing whitespace.
    one and a half  
    warning: 1 line applied after fixing whitespace errors.
    $ git diff; echo 'garbage' | git apply; git apply --allow-empty < msg; git apply nowhere.patch; git apply < .git/HEAD
    diff --git a/n b/n
    index 0719398..99f88e8 100644
    --- a/n
    +++ b/n
    @@ -1,4 +1,5 @@
     1
    +one and a half
     2
     3
     4
    error: No valid patches in input (allow with "--allow-empty")
    msg: no such file
    error: can't open patch 'nowhere.patch': No such file or directory
    error: No valid patches in input (allow with "--allow-empty")
    [128]

Patches since a commit leave out what it contains, also when all happened in the same second.

    $ git init -q -b main since; cd since; echo c1 > f; git add f; GIT_COMMITTER_DATE='@1700000000 +0000' git commit -qm c1; echo c2 > f; git add f; GIT_COMMITTER_DATE='@1700000000 +0000' git commit -qm c2; echo c3 > f; git add f; GIT_COMMITTER_DATE='@1700000000 +0000' git commit -qm c3; git switch -qc side; echo side > s; git add s; GIT_COMMITTER_DATE='@1700000000 +0000' git commit -qm side; git switch -q main; echo c4 > f; git add f; GIT_COMMITTER_DATE='@1700000000 +0000' git commit -qm c4; echo c5 > f; git add f; GIT_COMMITTER_DATE='@1700000000 +0000' git commit -qm c5; GIT_COMMITTER_DATE='@1700000000 +0000' git merge -qm merged side; echo c6 > f; git add f; GIT_COMMITTER_DATE='@1700000000 +0000' git commit -qm c6
    $ git format-patch HEAD~2; git format-patch --stdout --cover-letter HEAD~3 | grep Subject; git format-patch HEAD~2..; git format-patch -3 HEAD
    0001-side.patch
    0002-c6.patch
    Subject: [PATCH 0/3] *** SUBJECT HERE ***
    Subject: [PATCH 1/3] side
    Subject: [PATCH 2/3] c5
    Subject: [PATCH 3/3] c6
    0001-side.patch
    0002-c6.patch
    0001-side.patch
    0002-c5.patch
    0003-c6.patch
