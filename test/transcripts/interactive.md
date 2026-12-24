# Asking hunk by hunk

    $ git init -q -b main && seq 30 > n && printf 'a\nb\nc\nd\ne\nf\n' > s && echo x > x && git add . && git commit -qm one
    $ printf '1\ntwo\n' > n && seq 3 14 >> n && echo new >> n && seq 15 29 >> n && echo thirty >> n && printf 'a\nB\nc\nD\ne\nf\n' > s && chmod +x x && echo fresh > fresh

## add --patch

    $ printf '?\ny\nn\nq\n' | git add -p; git diff --cached; git reset -q
    diff --git a/n b/n
    index e8823e1..f622113 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? y - stage this hunk
    n - do not stage this hunk
    q - quit; do not stage this hunk or any of the remaining ones
    a - stage this hunk and all later hunks in the file
    d - do not stage this hunk or any of the later hunks in the file
    j - go to the next undecided hunk, roll over at the bottom
    J - go to the next hunk, roll over at the bottom
    k - go to the previous undecided hunk, roll over at the top
    K - go to the previous hunk, roll over at the top
    g - select a hunk to go to
    / - search for a hunk matching the given regex
    e - manually edit the current hunk
    p - print the current hunk
    P - print the current hunk using the pager
    ? - print help
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -12,6 +12,7 @@
     12
     13
     14
    +new
     15
     16
     17
    (2/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +28,4 @@
     27
     28
     29
    -30
    +thirty
    (3/3) Stage this hunk [y,n,q,a,d,K,J,g,/,e,p,P,?]? 
    diff --git a/n b/n
    index e8823e1..21f93c8 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    $ printf 's\ny\nn\nd\n' | git add -p s; git diff --cached; git reset -q
    diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -1,6 +1,6 @@
     a
    -b
    +B
     c
    -d
    +D
     e
     f
    (1/1) Stage this hunk [y,n,q,a,d,s,e,p,P,?]? Split into 2 hunks.
    @@ -1,3 +1,3 @@
     a
    -b
    +B
     c
    (1/2) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -3,4 +3,4 @@
     c
    -d
    +D
     e
     f
    (2/2) Stage this hunk [y,n,q,a,d,K,J,g,/,e,p,P,?]? 
    diff --git a/s b/s
    index 0fdf397..91ac79b 100644
    --- a/s
    +++ b/s
    @@ -1,5 +1,5 @@
     a
    -b
    +B
     c
     d
     e
    $ printf 'J\nJ\nK\nj\nk\ng\n2\n/new\ny\na\n' | git add -p n; git diff --cached --stat; git reset -q
    diff --git a/n b/n
    index e8823e1..f622113 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -12,6 +12,7 @@
     12
     13
     14
    +new
     15
     16
     17
    (2/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +28,4 @@
     27
     28
     29
    -30
    +thirty
    (3/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -12,6 +12,7 @@
     12
     13
     14
    +new
     15
     16
     17
    (2/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +28,4 @@
     27
     28
     29
    -30
    +thirty
    (3/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -12,6 +12,7 @@
     12
     13
     14
    +new
     15
     16
     17
    (2/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]?   1:  -1,5 +1,5          -2
      2:  -12,6 +12,7        +new
      3:  -27,4 +28,4        -30
    go to which hunk? (2/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? (2/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +28,4 @@
     27
     28
     29
    -30
    +thirty
    (3/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,K,J,g,/,e,p,P,?]? 
     n | 3 ++-
     1 file changed, 2 insertions(+), 1 deletion(-)
    $ printf 'n\nn\nn\nn\nn\nn\ny\n' | git add -p; git diff --cached; git reset -q; printf 'zz\n\ng\n99\n/(\nP\nq\n' | git add -p n; printf 'a\nd\na\n' | git add -p; git status -s; git reset -q; git add -p nothing; git -c interactive.singleKey=false add -p < fresh
    diff --git a/n b/n
    index e8823e1..f622113 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -12,6 +12,7 @@
     12
     13
     14
    +new
     15
     16
     17
    (2/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +28,4 @@
     27
     28
     29
    -30
    +thirty
    (3/3) Stage this hunk [y,n,q,a,d,K,J,g,/,e,p,P,?]? 
    diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -1,6 +1,6 @@
     a
    -b
    +B
     c
    -d
    +D
     e
     f
    (1/1) Stage this hunk [y,n,q,a,d,s,e,p,P,?]? 
    diff --git a/x b/x
    old mode 100644
    new mode 100755
    (1/1) Stage mode change [y,n,q,a,d,p,P,?]? 
    diff --git a/n b/n
    index e8823e1..f622113 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? Only one letter is expected, got 'zz'
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]?   1:  -1,5 +1,5          -2
      2:  -12,6 +12,7        +new
      3:  -27,4 +28,4        -30
    go to which hunk? Sorry, only 3 hunks available.
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? Malformed search regexp (: Unmatched ( or \(
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? 
    diff --git a/n b/n
    index e8823e1..f622113 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? 
    diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -1,6 +1,6 @@
     a
    -b
    +B
     c
    -d
    +D
     e
     f
    (1/1) Stage this hunk [y,n,q,a,d,s,e,p,P,?]? 
    diff --git a/x b/x
    old mode 100644
    new mode 100755
    (1/1) Stage mode change [y,n,q,a,d,p,P,?]? 
    M  n
     M s
    M  x
    ?? fresh
    No changes.
    diff --git a/n b/n
    index e8823e1..f622113 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? Only one letter is expected, got 'fresh'
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? 
    $ git -c color.ui=always add -p s < fresh; git add -p -U0 s < fresh; git add -N fresh; printf 'y\n' | git add -p fresh; git diff --cached --stat; git reset -q
    \e[1mdiff --git a/s b/s\e[m
    \e[1mindex 0fdf397..0723241 100644\e[m
    \e[1m--- a/s\e[m
    \e[1m+++ b/s\e[m
    \e[36m@@ -1,6 +1,6 @@\e[m
     a\e[m
    \e[31m-b\e[m
    \e[32m+\e[m\e[32mB\e[m
     c\e[m
    \e[31m-d\e[m
    \e[32m+\e[m\e[32mD\e[m
     e\e[m
     f\e[m
    \e[1;34m(1/1) Stage this hunk [y,n,q,a,d,s,e,p,P,?]? \e[m\e[1;31mOnly one letter is expected, got 'fresh'\e[m
    \e[1;34m(1/1) Stage this hunk [y,n,q,a,d,s,e,p,P,?]? \e[m
    diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -2 +2 @@ a
    -b
    +B
    (1/2) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? Only one letter is expected, got 'fresh'
    (1/2) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? 
    diff --git a/fresh b/fresh
    new file mode 100644
    index 0000000..92d5444
    --- /dev/null
    +++ b/fresh
    @@ -0,0 +1 @@
    +fresh
    (1/1) Stage addition [y,n,q,a,d,e,p,P,?]? 
     fresh | 1 +
     1 file changed, 1 insertion(+)

## add --interactive

    $ printf 's\nu\n1-2\n\ns\nr\n1\n\nd\n1\nq\n' | git add -i; git status -s
               staged     unstaged path
      1:    unchanged        +3/-2 n
      2:    unchanged        +2/-2 s
      3:    unchanged        +0/-0 x

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1:    unchanged        +3/-2 n
      2:    unchanged        +2/-2 s
      3:    unchanged        +0/-0 x

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1:    unchanged        +3/-2 [n]
      2:    unchanged        +2/-2 [s]
      3:    unchanged        +0/-0 [x]
    Update>>            staged     unstaged path
    * 1:    unchanged        +3/-2 [n]
    * 2:    unchanged        +2/-2 [s]
      3:    unchanged        +0/-0 [x]
    Update>> updated 2 paths

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1:        +3/-2      nothing n
      2:        +2/-2      nothing s
      3:    unchanged        +0/-0 x

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1:        +3/-2      nothing [n]
      2:        +2/-2      nothing [s]
    Revert>>            staged     unstaged path
    * 1:        +3/-2      nothing [n]
      2:        +2/-2      nothing [s]
    Revert>> reverted 1 path

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1:        +2/-2      nothing [s]
    Review diff>> diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -1,6 +1,6 @@
     a
    -b
    +B
     c
    -d
    +D
     e
     f

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now> Bye.
     M n
    M  s
     M x
    ?? fresh
    $ printf 'a\n*\n\np\n2\n\ny\nq\n' | git add -i; git status -s; printf 'h\nx\n9\nu\n?\n9\n*\n-1\n\nq\n' | git add -i; git status -s; git reset -q
               staged     unstaged path
      1:    unchanged        +3/-2 n
      2:        +2/-2      nothing s
      3:    unchanged        +0/-0 x

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1: [f]resh
    Add untracked>> added 1 path

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now> *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1:    unchanged        +3/-2 [n]
      2:    unchanged        +0/-0 [x]
    Patch update>>            staged     unstaged path
      1:    unchanged        +3/-2 [n]
    * 2:    unchanged        +0/-0 [x]
    Patch update>> diff --git a/x b/x
    old mode 100644
    new mode 100755
    (1/1) Stage mode change [y,n,q,a,d,p,P,?]? 
    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now> Bye.
    A  fresh
     M n
    M  s
    M  x
               staged     unstaged path
      1:        +1/-0      nothing fresh
      2:    unchanged        +3/-2 n
      3:        +2/-2      nothing s
      4:        +0/-0      nothing x

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now> status        - show paths with changes
    update        - add working tree state to the staged set of changes
    revert        - revert staged set of changes back to the HEAD version
    patch         - pick hunks and update selectively
    diff          - view diff between HEAD and index
    add untracked - add contents of untracked files to the staged set of changes
    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now> *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now> *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1:    unchanged        +3/-2 [n]
    Update>> Prompt help:
    1          - select a single item
    3-5        - select a range of items
    2-3,6-9    - select multiple ranges
    foo        - select item based on unique prefix
    -...       - unselect specified items
    *          - choose all items
               - (empty) finish selecting
               staged     unstaged path
      1:    unchanged        +3/-2 [n]
    Update>>            staged     unstaged path
      1:    unchanged        +3/-2 [n]
    Update>> updated 1 path

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now>            staged     unstaged path
      1:        +1/-0      nothing fresh
      2:        +3/-2      nothing n
      3:        +2/-2      nothing s
      4:        +0/-0      nothing x

    *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now> *** Commands ***
      1: [s]tatus	  2: [u]pdate	  3: [r]evert	  4: [a]dd untracked
      5: [p]atch	  6: [d]iff	  7: [q]uit	  8: [h]elp
    What now> Bye.
    A  fresh
    M  n
    M  s
    M  x
    Huh (x)?
    Huh (9)?
    Huh (9)?

## The others

    $ printf 'y\nn\nn\nn\n' | git commit -p -m "part of it"; git show --stat --format=%s; git add -A; printf 'y\nn\ny\nn\nn\n' | git reset -p; git status -s; git reset -q
    diff --git a/n b/n
    index e8823e1..f622113 100644
    --- a/n
    +++ b/n
    @@ -1,5 +1,5 @@
     1
    -2
    +two
     3
     4
     5
    (1/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -12,6 +12,7 @@
     12
     13
     14
    +new
     15
     16
     17
    (2/3) Stage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +28,4 @@
     27
     28
     29
    -30
    +thirty
    (3/3) Stage this hunk [y,n,q,a,d,K,J,g,/,e,p,P,?]? 
    diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -1,6 +1,6 @@
     a
    -b
    +B
     c
    -d
    +D
     e
     f
    (1/1) Stage this hunk [y,n,q,a,d,s,e,p,P,?]? 
    diff --git a/x b/x
    old mode 100644
    new mode 100755
    (1/1) Stage mode change [y,n,q,a,d,p,P,?]? 
    [main 9b4bb4a] part of it
     Author: Ada <ada@example.com>
     1 file changed, 1 insertion(+), 1 deletion(-)
    part of it

     n | 2 +-
     1 file changed, 1 insertion(+), 1 deletion(-)
    diff --git a/fresh b/fresh
    new file mode 100644
    index 0000000..92d5444
    --- /dev/null
    +++ b/fresh
    @@ -0,0 +1 @@
    +fresh
    (1/1) Unstage addition [y,n,q,a,d,e,p,P,?]? 
    diff --git a/n b/n
    index 21f93c8..f622113 100644
    --- a/n
    +++ b/n
    @@ -12,6 +12,7 @@ two
     12
     13
     14
    +new
     15
     16
     17
    (1/2) Unstage this hunk [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +28,4 @@ two
     27
     28
     29
    -30
    +thirty
    (2/2) Unstage this hunk [y,n,q,a,d,K,J,g,/,e,p,P,?]? 
    diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -1,6 +1,6 @@
     a
    -b
    +B
     c
    -d
    +D
     e
     f
    (1/1) Unstage this hunk [y,n,q,a,d,s,e,p,P,?]? 
    diff --git a/x b/x
    old mode 100644
    new mode 100755
    (1/1) Unstage mode change [y,n,q,a,d,p,P,?]? 
    MM n
    M  s
    M  x
    ?? fresh
    $ printf 'y\nn\nn\nn\n' | git checkout -p; git status -s; printf 'y\nn\nn\nn\n' | git restore -p s; git diff --stat; printf 'y\nn\nn\nn\nn\n' | git stash -p; git stash show -p; git status -s; git stash pop -q
    diff --git a/n b/n
    index 21f93c8..f622113 100644
    --- a/n
    +++ b/n
    @@ -12,6 +12,7 @@ two
     12
     13
     14
    +new
     15
     16
     17
    (1/2) Discard this hunk from worktree [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +28,4 @@ two
     27
     28
     29
    -30
    +thirty
    (2/2) Discard this hunk from worktree [y,n,q,a,d,K,J,g,/,e,p,P,?]? 
    diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -1,6 +1,6 @@
     a
    -b
    +B
     c
    -d
    +D
     e
     f
    (1/1) Discard this hunk from worktree [y,n,q,a,d,s,e,p,P,?]? 
    diff --git a/x b/x
    old mode 100644
    new mode 100755
    (1/1) Discard mode change from worktree [y,n,q,a,d,p,P,?]? 
     M n
     M s
     M x
    ?? fresh
    diff --git a/s b/s
    index 0fdf397..0723241 100644
    --- a/s
    +++ b/s
    @@ -1,6 +1,6 @@
     a
    -b
    +B
     c
    -d
    +D
     e
     f
    (1/1) Discard this hunk from worktree [y,n,q,a,d,s,e,p,P,?]? 
     n | 2 +-
     x | 0
     2 files changed, 1 insertion(+), 1 deletion(-)
    diff --git a/n b/n
    index 21f93c8..d1eed90 100644
    --- a/n
    +++ b/n
    @@ -27,4 +27,4 @@ two
     27
     28
     29
    -30
    +thirty
    (1/1) Stash this hunk [y,n,q,a,d,e,p,P,?]? 
    diff --git a/x b/x
    old mode 100644
    new mode 100755
    (1/1) Stash mode change [y,n,q,a,d,p,P,?]? 
    Saved working directory and index state WIP on main: 9b4bb4a part of it
    diff --git a/n b/n
    index 21f93c8..d1eed90 100644
    --- a/n
    +++ b/n
    @@ -27,4 +27,4 @@ two
     27
     28
     29
    -30
    +thirty
     M x
    ?? fresh
    $ printf 'y\ny\ny\ny\ny\n' | git checkout -p HEAD~1; git status -s; printf 'n\ny\nn\nn\nn\n' | git restore -p --source=HEAD~1 --staged --worktree; printf 'y\ny\ny\n' | git reset -p HEAD~1; git diff --cached --stat; git reset -q --hard
    diff --git b/n a/n
    index d1eed90..e8823e1 100644
    --- b/n
    +++ a/n
    @@ -1,5 +1,5 @@
     1
    -two
    +2
     3
     4
     5
    (1/2) Apply this hunk to index and worktree [y,n,q,a,d,k,K,j,J,g,/,e,p,P,?]? @@ -27,4 +27,4 @@ two
     27
     28
     29
    -thirty
    +30
    (2/2) Apply this hunk to index and worktree [y,n,q,a,d,K,J,g,/,e,p,P,?]? The selected hunks do not apply to the index!
    Apply them to the worktree anyway? 
    diff --git b/x a/x
    old mode 100755
    new mode 100644
    (1/1) Apply mode change to index and worktree [y,n,q,a,d,p,P,?]? 
     M n
    ?? fresh
    No changes.
    diff --git b/n a/n
    index 21f93c8..e8823e1 100644
    --- b/n
    +++ a/n
    @@ -1,5 +1,5 @@
     1
    -two
    +2
     3
     4
     5
    (1/1) Apply this hunk to index [y,n,q,a,d,e,p,P,?]? 
     n | 2 +-
     1 file changed, 1 insertion(+), 1 deletion(-)
    error: patch failed: n:27
    error: n: patch does not apply
    warning: x has type 100644, expected 100755
    warning: x has type 100644, expected 100755

## clean --interactive

    $ mkdir d && echo 1 > d/a && echo 2 > b && echo 3 > c && printf 'h\nf\n*c\n\ns\n1\n\na\ny\nn\nn\n' | git clean -i -d; ls; printf 'q\n' | git clean -id; printf 'c\n' | git clean -id; ls; printf '9\nzz\ns\n*\n-1\n\nc\n' | git clean -id; ls
    Would remove the following items:
      b      c      d/     fresh
    *** Commands ***
        1: clean                2: filter by pattern    3: select by numbers
        4: ask each             5: quit                 6: help
    What now> clean               - start cleaning
    filter by pattern   - exclude items from deletion
    select by numbers   - select items to be deleted by numbers
    ask each            - confirm each deletion (like "rm -i")
    quit                - stop cleaning
    help                - this screen
    ?                   - help for prompt selection
    Would remove the following items:
      b      c      d/     fresh
    *** Commands ***
        1: clean                2: filter by pattern    3: select by numbers
        4: ask each             5: quit                 6: help
    What now>   b      c      d/     fresh
    Input ignore patterns>>   b      d/     fresh
    Input ignore patterns>> Would remove the following items:
      b      d/     fresh
    *** Commands ***
        1: clean                2: filter by pattern    3: select by numbers
        4: ask each             5: quit                 6: help
    What now>     1: b        2: d/       3: fresh
    Select items to delete>>   * 1: b        2: d/       3: fresh
    Select items to delete>> Would remove the following item:
      b
    *** Commands ***
        1: clean                2: filter by pattern    3: select by numbers
        4: ask each             5: quit                 6: help
    What now> Remove b [y/N]? Removing b
    .git
    c
    d
    fresh
    n
    s
    x
    Would remove the following items:
      c      d/     fresh
    *** Commands ***
        1: clean                2: filter by pattern    3: select by numbers
        4: ask each             5: quit                 6: help
    What now> Bye.
    Would remove the following items:
      c      d/     fresh
    *** Commands ***
        1: clean                2: filter by pattern    3: select by numbers
        4: ask each             5: quit                 6: help
    What now> Removing c
    Removing d/
    Removing fresh
    .git
    n
    s
    x
    .git
    n
    s
    x
