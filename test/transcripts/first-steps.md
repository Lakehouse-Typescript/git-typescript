# First steps

A new repository, two commits and what git says about them.

    $ git init -b main
    Initialized empty Git repository in /w/.git/
    $ echo one > a.txt
    $ git status
    On branch main

    No commits yet

    Untracked files:
      (use "git add <file>..." to include in what will be committed)
    	a.txt

    nothing added to commit but untracked files present (use "git add" to track)
    $ git add a.txt
    $ git commit -m "first commit"
    [main (root-commit) f564f4a] first commit
     Author: Ada <ada@example.com>
     1 file changed, 1 insertion(+)
     create mode 100644 a.txt
    $ printf 'one\ntwo\n' > a.txt && mkdir dir && echo x > dir/b
    $ git status -s
     M a.txt
    ?? dir/
    $ git diff
    diff --git a/a.txt b/a.txt
    index 5626abf..814f4a4 100644
    --- a/a.txt
    +++ b/a.txt
    @@ -1 +1,2 @@
     one
    +two
    $ git commit -am second
    [main ff1e0e9] second
     Author: Ada <ada@example.com>
     1 file changed, 1 insertion(+)
    $ git log
    commit ff1e0e94973d46e1d0a84f517c454e6b91e1ce45
    Author: Ada <ada@example.com>
    Date:   Tue Nov 14 23:20:20 2023 +0100

        second

    commit f564f4aa51c09dafcc2c35a3fe30caad2d608804
    Author: Ada <ada@example.com>
    Date:   Tue Nov 14 23:17:20 2023 +0100

        first commit
    $ git log --oneline --stat
    ff1e0e9 second
     a.txt | 1 +
     1 file changed, 1 insertion(+)
    f564f4a first commit
     a.txt | 1 +
     1 file changed, 1 insertion(+)
    $ git show nowhere
    fatal: ambiguous argument 'nowhere': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]
    $ X=$(git rev-parse HEAD~1)
    $ echo $X
    f564f4aa51c09dafcc2c35a3fe30caad2d608804
    $ git cat-file -p $X
    tree 20e50a07feffafe7699bf38ff4027a606f406eaa
    author Ada <ada@example.com> 1700000240 +0100
    committer Grace <grace@example.com> 1700000240 +0100

    first commit
    $ git hash-object -w --stdin <<
    > from here
    > to there
    329a9e16a2ebddcfded68753c7dec924c9d36701
    $ git ls-files -s | sort
    100644 814f4a422927b82f5f8a43f8fab6d3839e3983f2 0	a.txt
