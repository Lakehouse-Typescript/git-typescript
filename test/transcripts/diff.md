# Differences

    $ git init -q -b main
    $ seq 20 > numbers && echo 'int main() { return 0; }' > m.c && printf 'a\0b' > bin && printf 'no end' > tail
    $ git add . && git commit -qm one
    $ seq 2 21 > numbers && echo 'int  main(void) { return 1; }' > m.c && printf 'a\0c' > bin && printf 'no end\n' > tail && echo new > added

## Output formats

    $ git diff
    diff --git a/bin b/bin
    index 20b5be9..88f3700 100644
    Binary files a/bin and b/bin differ
    diff --git a/m.c b/m.c
    index 76e8197..a48674d 100644
    --- a/m.c
    +++ b/m.c
    @@ -1 +1 @@
    -int main() { return 0; }
    +int  main(void) { return 1; }
    diff --git a/numbers b/numbers
    index 0ff3bbb..db76473 100644
    --- a/numbers
    +++ b/numbers
    @@ -1,4 +1,3 @@
    -1
     2
     3
     4
    @@ -18,3 +17,4 @@
     18
     19
     20
    +21
    diff --git a/tail b/tail
    index d514c78..739de32 100644
    --- a/tail
    +++ b/tail
    @@ -1 +1 @@
    -no end
    \ No newline at end of file
    +no end
    $ git diff --stat; git diff --numstat; git diff --shortstat; git diff --dirstat
     bin     | Bin 3 -> 3 bytes
     m.c     |   2 +-
     numbers |   2 +-
     tail    |   2 +-
     4 files changed, 3 insertions(+), 3 deletions(-)
    -	-	bin
    1	1	m.c
    1	1	numbers
    1	1	tail
     4 files changed, 3 insertions(+), 3 deletions(-)
    $ git diff --raw; git diff --name-only; git diff --name-status; git diff --summary
    :100644 100644 20b5be9 0000000 M	bin
    :100644 100644 76e8197 0000000 M	m.c
    :100644 100644 0ff3bbb 0000000 M	numbers
    :100644 100644 d514c78 0000000 M	tail
    bin
    m.c
    numbers
    tail
    M	bin
    M	m.c
    M	numbers
    M	tail
    $ git diff -z --raw | nul
    :100644 100644 20b5be9 0000000 M
    bin
    :100644 100644 76e8197 0000000 M
    m.c
    :100644 100644 0ff3bbb 0000000 M
    numbers
    :100644 100644 d514c78 0000000 M
    tail
    $ git diff -U0 numbers
    diff --git a/numbers b/numbers
    index 0ff3bbb..db76473 100644
    --- a/numbers
    +++ b/numbers
    @@ -1 +0,0 @@
    -1
    @@ -20,0 +20 @@
    +21
    $ git diff -U1 --inter-hunk-context=20 numbers
    diff --git a/numbers b/numbers
    index 0ff3bbb..db76473 100644
    --- a/numbers
    +++ b/numbers
    @@ -1,20 +1,20 @@
    -1
     2
     3
     4
     5
     6
     7
     8
     9
     10
     11
     12
     13
     14
     15
     16
     17
     18
     19
     20
    +21
    $ git diff --word-diff m.c
    diff --git a/m.c b/m.c
    index 76e8197..a48674d 100644
    --- a/m.c
    +++ b/m.c
    @@ -1 +1 @@
    int  [-main()-]{+main(void)+} { return [-0;-]{+1;+} }
    $ git diff --word-diff=porcelain m.c
    diff --git a/m.c b/m.c
    index 76e8197..a48674d 100644
    --- a/m.c
    +++ b/m.c
    @@ -1 +1 @@
     int  
    -main()
    +main(void)
      { return 
    -0;
    +1;
      }
    ~
    $ git diff --color-words='[a-z]+' m.c
    \e[1mdiff --git a/m.c b/m.c\e[m
    \e[1mindex 76e8197..a48674d 100644\e[m
    \e[1m--- a/m.c\e[m
    \e[1m+++ b/m.c\e[m
    \e[36m@@ -1 +1 @@\e[m
    int  main(\e[32mvoid\e[m) { return 1; }
    $ git diff --color --ws-error-highlight=all tail
    \e[1mdiff --git a/tail b/tail\e[m
    \e[1mindex d514c78..739de32 100644\e[m
    \e[1m--- a/tail\e[m
    \e[1m+++ b/tail\e[m
    \e[36m@@ -1 +1 @@\e[m
    \e[31m-\e[m\e[31mno end\e[m
    \ No newline at end of file\e[m
    \e[32m+\e[m\e[32mno end\e[m
    $ git diff --binary bin
    diff --git a/bin b/bin
    index 20b5be91886d0b6f26dc98a225c0dac05fe2c86e..88f37001cec36655decf891d4244853aaa51a00a 100644
    GIT binary patch
    literal 3
    KcmYdfNCp4_i2%g_

    literal 3
    KcmYdfNCE%>hycU@
    $ git diff --full-index --abbrev=10 --no-prefix m.c
    diff --git m.c m.c
    index 76e8197013aabca95639bb3d9e5de847b0c0a5fd..a48674dde03b7e4d285b6d795e335f5d0a6b5bea 100644
    --- m.c
    +++ m.c
    @@ -1 +1 @@
    -int main() { return 0; }
    +int  main(void) { return 1; }
    $ git diff --src-prefix=old/ --dst-prefix=new/ --line-prefix='| ' tail
    | diff --git old/tail new/tail
    | index d514c78..739de32 100644
    | --- old/tail
    | +++ new/tail
    | @@ -1 +1 @@
    | -no end
    | \ No newline at end of file
    | +no end
    $ git diff --compact-summary --stat=40,20 -R
     bin     | Bin 3 -> 3 bytes
     m.c     |   2 +-
     numbers |   2 +-
     tail    |   2 +-
     4 files changed, 3 insertions(+), 3 deletions(-)
    $ git diff -w m.c; git diff --ignore-all-space --stat
    diff --git a/m.c b/m.c
    index 76e8197..a48674d 100644
    --- a/m.c
    +++ b/m.c
    @@ -1 +1 @@
    -int main() { return 0; }
    +int  main(void) { return 1; }
     bin     | Bin 3 -> 3 bytes
     m.c     |   2 +-
     numbers |   2 +-
     3 files changed, 2 insertions(+), 2 deletions(-)
    $ git diff --exit-code tail
    diff --git a/tail b/tail
    index d514c78..739de32 100644
    --- a/tail
    +++ b/tail
    @@ -1 +1 @@
    -no end
    \ No newline at end of file
    +no end
    [1]
    $ git diff --quiet
    [1]
    $ git diff --check
    $ printf 'x  \n\ty\n \tz\n\n' > ws && git add ws; git diff --cached --check
    ws:1: trailing whitespace.
    +x  
    ws:3: space before tab in indent.
    + 	z
    ws:4: new blank line at EOF.
    [2]
    $ git diff --output=out tail; cat out
    diff --git a/tail b/tail
    index d514c78..739de32 100644
    --- a/tail
    +++ b/tail
    @@ -1 +1 @@
    -no end
    \ No newline at end of file
    +no end

## Renames and copies

    $ rm out && git reset -q --hard && git mv numbers digits && echo tail >> digits && cp m.c copy.c && echo 'int other;' >> m.c && git add -A
    $ git diff --cached --stat
     added             | 1 +
     copy.c            | 1 +
     numbers => digits | 1 +
     m.c               | 1 +
     4 files changed, 4 insertions(+)
    $ git diff --cached -C --name-status
    A	added
    C100	m.c	copy.c
    R091	numbers	digits
    M	m.c
    $ git diff --cached -C --find-copies-harder --summary
     create mode 100644 added
     copy m.c => copy.c (100%)
     rename numbers => digits (91%)
    $ git diff --cached --no-renames --name-status
    A	added
    A	copy.c
    A	digits
    M	m.c
    D	numbers
    $ git diff --cached -M100% --summary
     create mode 100644 added
     create mode 100644 copy.c
     create mode 100644 digits
     delete mode 100644 numbers
    $ git diff --cached --diff-filter=R --name-status; git diff --cached --diff-filter=ad --name-status
    R091	numbers	digits
    R091	numbers	digits
    M	m.c
    $ git diff --cached -D --stat; git diff --cached -B --stat
     added             | 1 +
     copy.c            | 1 +
     numbers => digits | 1 +
     m.c               | 1 +
     4 files changed, 4 insertions(+)
     added             | 1 +
     copy.c            | 1 +
     numbers => digits | 1 +
     m.c               | 1 +
     4 files changed, 4 insertions(+)
    $ git commit -qm two

## Between commits and files

    $ git diff HEAD~1 HEAD --stat -- digits; git diff HEAD~1..HEAD --name-only; git diff HEAD^!  --shortstat
     digits | 21 +++++++++++++++++++++
     1 file changed, 21 insertions(+)
    added
    copy.c
    digits
    m.c
     4 files changed, 4 insertions(+)
    $ git diff HEAD:m.c HEAD~1:m.c
    diff --git a/m.c b/m.c
    index 779a1d0..76e8197 100644
    --- a/m.c
    +++ b/m.c
    @@ -1,2 +1 @@
     int main() { return 0; }
    -int other;
    $ git diff --no-index m.c copy.c
    diff --git a/m.c b/copy.c
    index 779a1d0..76e8197 100644
    --- a/m.c
    +++ b/copy.c
    @@ -1,2 +1 @@
     int main() { return 0; }
    -int other;
    [1]
    $ git diff HEAD~1 HEAD --relative=nothing
    $ git diff nowhere
    fatal: ambiguous argument 'nowhere': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]
    $ git diff HEAD~1 HEAD -S'other' --name-only; git diff HEAD~1 HEAD -G'int' --name-only; git diff HEAD~1 HEAD -S'other' --pickaxe-all --name-only
    m.c
    copy.c
    m.c
    added
    copy.c
    digits
    m.c
    $ git diff-tree HEAD; git diff-tree -r --no-commit-id --name-status -M HEAD; git diff-tree -p --root HEAD~1 -- tail
    afb1c334c2b652f46846be2fbe5b53d500b7919f
    :000000 100644 0000000000000000000000000000000000000000 3e757656cf36eca53338e520d134963a44f793f8 A	added
    :000000 100644 0000000000000000000000000000000000000000 76e8197013aabca95639bb3d9e5de847b0c0a5fd A	copy.c
    :000000 100644 0000000000000000000000000000000000000000 4e6344d7725bfd7bcdaab53e81babecb10207a74 A	digits
    :100644 100644 76e8197013aabca95639bb3d9e5de847b0c0a5fd 779a1d0431014ebe2d9e810e63ba3d3018327eab M	m.c
    :100644 000000 0ff3bbb9c8bba2291654cd64067fa417ff54c508 0000000000000000000000000000000000000000 D	numbers
    A	added
    A	copy.c
    R091	numbers	digits
    M	m.c
    8bc9a1dc3be017c2cd61b032ab1215bd627aa816
    diff --git a/tail b/tail
    new file mode 100644
    index 0000000..d514c78
    --- /dev/null
    +++ b/tail
    @@ -0,0 +1 @@
    +no end
    \ No newline at end of file
    $ echo z >> tail && git diff-files; git diff-index HEAD; git diff-index --cached HEAD; git diff-index -p HEAD
    :100644 100644 d514c78b7520813632e783961fe3647f1e889fa8 0000000000000000000000000000000000000000 M	tail
    :100644 100644 d514c78b7520813632e783961fe3647f1e889fa8 0000000000000000000000000000000000000000 M	tail
    diff --git a/tail b/tail
    index d514c78..7270aa7 100644
    --- a/tail
    +++ b/tail
    @@ -1 +1 @@
    -no end
    \ No newline at end of file
    +no endz

## Algorithms

    $ printf 'a\nb\nc\na\nb\nb\na\n' > one && printf 'c\nb\na\nb\na\nc\n' > two
    $ git diff --no-index --minimal one two
    diff --git a/one b/two
    index 4eca417..5640cf3 100644
    --- a/one
    +++ b/two
    @@ -1,7 +1,6 @@
    -a
    -b
     c
    -a
     b
    +a
     b
     a
    +c
    [1]
    $ git diff --no-index --patience one two
    diff --git a/one b/two
    index 4eca417..5640cf3 100644
    --- a/one
    +++ b/two
    @@ -1,7 +1,6 @@
    -a
    -b
     c
    -a
     b
    +a
     b
     a
    +c
    [1]
    $ git diff --no-index --histogram one two
    diff --git a/one b/two
    index 4eca417..5640cf3 100644
    --- a/one
    +++ b/two
    @@ -1,7 +1,6 @@
    -a
    -b
     c
    -a
    -b
     b
     a
    +b
    +a
    +c
    [1]
    $ git diff --no-index --anchored=c one two
    diff --git a/one b/two
    index 4eca417..5640cf3 100644
    --- a/one
    +++ b/two
    @@ -1,7 +1,6 @@
    -a
    -b
     c
    -a
     b
    +a
     b
     a
    +c
    [1]
    $ printf 'def a\n  x\nend\n\ndef b\n  x\nend\n' > one && printf 'def a\n  x\nend\n\ndef c\n  x\nend\n\ndef b\n  x\nend\n' > two
    $ git diff --no-index one two
    diff --git a/one b/two
    index f0c0237..289e76a 100644
    --- a/one
    +++ b/two
    @@ -2,6 +2,10 @@ def a
       x
     end
     
    +def c
    +  x
    +end
    +
     def b
       x
     end
    [1]
    $ git diff --no-index --no-indent-heuristic one two
    diff --git a/one b/two
    index f0c0237..289e76a 100644
    --- a/one
    +++ b/two
    @@ -2,6 +2,10 @@ def a
       x
     end
     
    +def c
    +  x
    +end
    +
     def b
       x
     end
    [1]
    $ printf 'one\ntwo\nthree four five\nsix\n' > one && printf 'three four five\nsix\none\ntwo\n' > two
    $ git diff --no-index --color-moved --color one two
    \e[1mdiff --git a/one b/two\e[m
    \e[1mindex edc775a..2eb6301 100644\e[m
    \e[1m--- a/one\e[m
    \e[1m+++ b/two\e[m
    \e[36m@@ -1,4 +1,4 @@\e[m
    \e[31m-one\e[m
    \e[31m-two\e[m
     three four five\e[m
     six\e[m
    \e[32m+\e[m\e[32mone\e[m
    \e[32m+\e[m\e[32mtwo\e[m
    [1]
    $ printf 'a\n\nb\n' > one && printf 'a\nb\n\n\n' > two && git diff --no-index --ignore-blank-lines one two; git diff --no-index -I'^$' one two
