# Long-running filters and remote helpers

<!-- only: disk -->

The programs are in test/programs.

    $ git init -q -b main o && cd o && git config set filter.case.process filter.mjs && git config set filter.case.required true && echo '*.up filter=case' > .gitattributes && printf 'Hello\n' > a.up && printf 'Later\n' > wait.up && git add . && git commit -qm one; git cat-file -p :a.up; rm a.up wait.up; git checkout .; cat a.up wait.up; echo changed > a.up; git diff; echo fail > b.up; git add b.up; rm b.up; git config set filter.case.required false; echo fail > b.up; git add b.up; git cat-file -p :b.up; git reset -q --hard; cd ..; git init -q alone; cd alone; echo '*.up filter=case' > .gitattributes; git config set filter.case.process nothing; echo more > new.up; git add new.up; git cat-file -p :new.up; cd ..
    HELLO
    hello
    later
    diff --git a/a.up b/a.up
    index e427984..e9d25ac 100644
    --- a/a.up
    +++ b/a.up
    @@ -1 +1 @@
    -HELLO
    +CHANGED
    fail
    more
    error: external filter 'filter.mjs' signaled that 'wait.up' is now available although it has not been delayed earlier
    Updated 2 paths from the index
    fatal: b.up: clean filter 'case' failed
    error: cannot run nothing: No such file or directory
    error: cannot fork to run subprocess 'nothing'

    $ git clone test::$PWD/o c; cd c; git log --oneline; git commit -q --allow-empty -m two; git push origin HEAD:side; git fetch; git branch -a; git ls-remote; git clone nohelper::x; cd ..
    c75c9a7 one
    * main
      remotes/origin/HEAD -> origin/main
      remotes/origin/main
      remotes/origin/side
    c75c9a722a5c862bcbf3101c5bde4b0fd0728245	HEAD
    c75c9a722a5c862bcbf3101c5bde4b0fd0728245	refs/heads/main
    94456870ebce09cdea4b597f46cdc5519bf369b1	refs/heads/side
    Cloning into 'c'...
    To test::/w/o
     * [new branch]      HEAD -> side
    From test::/w/o
    Cloning into 'x'...
    git: 'remote-nohelper' is not a git command. See 'git --help'.
    fatal: remote helper 'nohelper' aborted session
    $ TEST_PLAIN=1 git clone test::$PWD/o d; cd d; git log --oneline; git commit -q --allow-empty -m three; TEST_PLAIN=1 git push origin HEAD:other; TEST_PLAIN=1 git fetch; git branch -a; TEST_PLAIN=1 git push origin :other; TEST_PLAIN=1 git ls-remote
    c75c9a7 one
    * main
      remotes/origin/HEAD -> origin/main
      remotes/origin/main
      remotes/origin/other
      remotes/origin/side
    c75c9a722a5c862bcbf3101c5bde4b0fd0728245	HEAD
    c75c9a722a5c862bcbf3101c5bde4b0fd0728245	refs/heads/main
    94456870ebce09cdea4b597f46cdc5519bf369b1	refs/heads/side
    Cloning into 'd'...
    To test::/w/o
     * [new branch]      HEAD -> other
    To test::/w/o
     - [deleted]         other
    From test::/w/o
