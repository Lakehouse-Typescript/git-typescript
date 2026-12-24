# Files too big for memory

<!-- only: disk memory -->

    $ git init -q -b main; git config set core.bigFileThreshold 2k; seq 900 > big; seq 3 > small; git add .; git commit -qm one; git cat-file -s :big; git cat-file blob :big | wc; seq 901 > big; git status -s; git diff; git diff --stat; git diff --numstat; git add big; git commit -qm two; git log --stat --format=%s; git fsck; git gc -q; git fsck
    3492
    900
     M big
    diff --git a/big b/big
    index c680708..15ce53d 100644
    Binary files a/big and b/big differ
     big | Bin 3492 -> 3496 bytes
     1 file changed, 0 insertions(+), 0 deletions(-)
    -	-	big
    two

     big | Bin 3492 -> 3496 bytes
     1 file changed, 0 insertions(+), 0 deletions(-)
    one

     big   | Bin 0 -> 3492 bytes
     small |   3 +++
     2 files changed, 3 insertions(+)

    $ rm big; git checkout big; cat big | wc; git archive HEAD | git get-tar-commit-id; git hash-object big; git hash-object --stdin < big; git clone -q --bare file://$PWD c; git -C c cat-file -s HEAD:big; seq 5000 > big; git stash; git stash show; git stash pop -q; git add big; git ls-files -s; git grep -c 900; git grep --cached -c 900; git blame -s big | head -1; git merge-file -p big big big | wc
    901
    3787335e873925db32587ab69b3dbba96100a07f
    15ce53d8376076a7eca0414bbcd2c694e13e3554
    15ce53d8376076a7eca0414bbcd2c694e13e3554
    3496
    Saved working directory and index state WIP on main: 3787335 two
     big | Bin 3496 -> 23893 bytes
     1 file changed, 0 insertions(+), 0 deletions(-)
    100644 7d1714969fc2d13373c41a4a5d71cedb3b280114 0	big
    100644 01e79c32a8c99c557f0757da7cb6d65b3414466d 0	small
    big:5
    big:5
    ^76ffc88    1) 1
    5000
    Updated 1 path from the index

    $ git -c core.bigFileThreshold=100 pack-objects --all -q p < /dev/null > /dev/null; git -c core.bigFileThreshold=100 index-pack p-*.pack > /dev/null; git config set core.compression 0; git config set pack.packSizeLimit 1m; git repack -adfq; git fast-export --all > all; git init -q imp; git -C imp -c core.bigFileThreshold=100 fast-import --quiet --big-file-threshold=100 < all; git -C imp log --stat --format=%s; echo '*.txt text eol=crlf' > .gitattributes; seq 1000 > c.txt; git add c.txt; git cat-file -s :c.txt; rm c.txt; git checkout c.txt; wc c.txt
    3893
    1000
    fatal: your current branch 'master' does not have any commits yet
    warning: in the working copy of 'c.txt', LF will be replaced by CRLF the next time Git touches it
    Updated 1 path from the index
