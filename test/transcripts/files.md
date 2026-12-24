# Files between work tree, index and commits

    $ git init -q -b main
    $ echo one > a && echo two > b && mkdir d/e && echo three > d/c && echo four > d/e/f && echo five > '-odd name'
    $ git add .
    $ git commit -qm base
    $ git status
    On branch main
    nothing to commit, working tree clean

## Changing, staging and taking back

    $ echo more >> a && echo more >> b && git add b && echo even more >> b && echo new > new
    $ git status
    On branch main
    Changes to be committed:
      (use "git restore --staged <file>..." to unstage)
    	modified:   b

    Changes not staged for commit:
      (use "git add <file>..." to update what will be committed)
      (use "git restore <file>..." to discard changes in working directory)
    	modified:   a
    	modified:   b

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	new
    $ git status --porcelain=v2 --branch
    # branch.oid 95f10715c3d51194ee9b6d81b812e158bf87e328
    # branch.head main
    1 .M N... 100644 100644 100644 5626abf0f72e58d7a153368ba57db4c673c0e171 5626abf0f72e58d7a153368ba57db4c673c0e171 a
    1 MM N... 100644 100644 100644 f719efd430d52bcfc8566a43b2eb655688d38871 2312e0bf948d866704355f61476cf65182393556 b
    ? new
    $ git diff --stat && git diff --cached --stat
     a | 1 +
     b | 1 +
     2 files changed, 2 insertions(+)
     b | 1 +
     1 file changed, 1 insertion(+)
    $ git restore b
    $ git restore --staged b
    $ git status -s
     M a
     M b
    ?? new
    $ git restore .
    $ git status -s
    ?? new
    $ git restore --source=nowhere a
    fatal: could not resolve 'nowhere'
    [128]
    $ git restore missing
    error: pathspec 'missing' did not match any file(s) known to git
    [1]

## Removing and renaming

    $ git rm a
    rm 'a'
    $ echo x >> b
    $ git rm b
    error: the following file has local modifications:
        b
    (use --cached to keep the file, or -f to force removal)
    [1]
    $ git rm --cached b
    rm 'b'
    $ git rm d
    fatal: not removing 'd' recursively without -r
    [128]
    $ git rm -r d
    rm 'd/c'
    rm 'd/e/f'
    $ git status -s
    D  a
    D  b
    D  d/c
    D  d/e/f
    ?? b
    ?? new
    $ git reset
    Unstaged changes after reset:
    D	a
    M	b
    D	d/c
    D	d/e/f
    $ git reset --hard
    HEAD is now at 95f1071 base
    $ git mv a z && git mv d moved
    $ git mv nothing something
    fatal: bad source, source=nothing, destination=something
    [128]
    $ git mv b z
    fatal: destination exists, source=b, destination=z
    [128]
    $ git status -s
    R  d/c -> moved/c
    R  d/e/f -> moved/e/f
    R  a -> z
    ?? new
    $ git commit -m "renames only"
    [main 196c7aa] renames only
     Author: Ada <ada@example.com>
     3 files changed, 0 insertions(+), 0 deletions(-)
     rename {d => moved}/c (100%)
     rename {d => moved}/e/f (100%)
     rename a => z (100%)
    $ git show --stat --summary --format=%s
    renames only

     {d => moved}/c   | 0
     {d => moved}/e/f | 0
     a => z           | 0
     3 files changed, 0 insertions(+), 0 deletions(-)
     rename {d => moved}/c (100%)
     rename {d => moved}/e/f (100%)
     rename a => z (100%)

## Resets

    $ git reset --soft HEAD~1 && git status -s
    R  d/c -> moved/c
    R  d/e/f -> moved/e/f
    R  a -> z
    ?? new
    $ git reset HEAD~1
    fatal: ambiguous argument 'HEAD~1': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]
    $ git reset -q ORIG_HEAD && git log --oneline
    196c7aa renames only
    95f1071 base
    $ echo dirty >> z && git reset --keep HEAD && git status -s
     M z
    ?? new
    $ git reset --merge HEAD~0 && git status -s
     M z
    ?? new
    $ git reset --hard HEAD~1
    HEAD is now at 95f1071 base
    $ ls d
    c
    e
    $ git reset a missing

## Cleaning up

    $ echo '*.log' > .gitignore && echo 1 > x.log && echo 2 > y && mkdir t && echo 3 > t/u
    $ git clean
    fatal: clean.requireForce is true and -f not given: refusing to clean
    [128]
    $ git clean -n
    Would remove .gitignore
    Would remove new
    Would remove y
    $ git clean -nd
    Would remove .gitignore
    Would remove new
    Would remove t/
    Would remove y
    $ git clean -ndx
    Would remove .gitignore
    Would remove new
    Would remove t/
    Would remove x.log
    Would remove y
    $ git clean -ndX
    Would remove x.log
    $ git clean -fd -e y
    Removing .gitignore
    Removing new
    Removing t/
    $ git status -s --ignored
    ?? x.log
    ?? y
    $ git clean -fdxq && git status -s --ignored && ls
    -odd name
    .git
    a
    b
    d

## Special files

    $ ln -s a link && chmod +x b && git add -A && git status -s && git diff --cached
    M  b
    A  link
    diff --git a/b b/b
    old mode 100644
    new mode 100755
    diff --git a/link b/link
    new file mode 120000
    index 0000000..2e65efe
    --- /dev/null
    +++ b/link
    @@ -0,0 +1 @@
    +a
    \ No newline at end of file
    $ git commit -qm "link and mode"
    $ git ls-files -s
    100644 54f9d6da5c91d556e6b54340b1327573073030af 0	-odd name
    100644 5626abf0f72e58d7a153368ba57db4c673c0e171 0	a
    100755 f719efd430d52bcfc8566a43b2eb655688d38871 0	b
    100644 2bdf67abb163a4ffb2d7f3f0880c9fe5068ce782 0	d/c
    100644 8510665149157c2bc901848c3e0b746954e9cbd9 0	d/e/f
    120000 2e65efe2a145dda7ee51d1741299f848e5bf752e 0	link
    $ rm link && echo file > link && git status -s && git diff --stat --summary
     T link
     link | 2 +-
     1 file changed, 1 insertion(+), 1 deletion(-)
     mode change 120000 => 100644 link
    $ git checkout -- link && git ls-files -t && git ls-files -d -m
    H -odd name
    H a
    H b
    H d/c
    H d/e/f
    H link
    $ git add -N fresh
    fatal: pathspec 'fresh' did not match any files
    [128]
    $ echo f > fresh && git add -N fresh && git diff && git diff --cached && git status -s
    diff --git a/fresh b/fresh
    new file mode 100644
    index 0000000..6a69f92
    --- /dev/null
    +++ b/fresh
    @@ -0,0 +1 @@
    +f
     A fresh
    $ git add --chmod=+x fresh && git ls-files -s fresh
    100755 6a69f92020f5df77af6e8813ff1232493383b708 0	fresh
    $ git add -n . && git add -u && git add ignored.log
    add 'fresh'
    fatal: pathspec 'ignored.log' did not match any files
    [128]
    $ echo 1 > ignored.log && git add ignored.log
    $ git add -f ignored.log && git status -s
    A  fresh
    A  ignored.log
    $ git ls-files -o && git ls-files -i -c -x '*.log' && git ls-files --error-unmatch nope
    ignored.log
    error: pathspec 'nope' did not match any file(s) known to git
    Did you forget to 'git add'?
    [1]

## All or nothing

    $ git init -q half; cd half; echo fresh > a; git init -q inner; git add a inner; git cat-file -e $(git hash-object a); git status -s; git add --ignore-errors a inner; git cat-file -p $(git hash-object a); echo later > b; git update-index --add b nothing; git cat-file -e $(git hash-object b); cd ..
    ?? a
    ?? inner/
    fresh
    error: 'inner/' does not have a commit checked out
    error: unable to index file 'inner/'
    fatal: adding files failed
    error: 'inner/' does not have a commit checked out
    error: unable to index file 'inner/'
    error: nothing: does not exist and --remove not passed
    fatal: Unable to process path nothing
