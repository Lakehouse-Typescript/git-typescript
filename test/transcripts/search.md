# Finding things

    $ git init -q -b main && mkdir src docs && printf 'int main(void)\n{\n\treturn helper(1);\n}\n\nint helper(int x)\n{\n\treturn x + 1;\n}\n' > src/main.c && printf 'Call helper with care.\nHELPER is a macro.\nfoo.bar\n' > docs/read.me && printf 'helper\0' > bin && git add . && git commit -qm one
    $ printf 'int main(void)\n{\n\treturn helper(1);\n}\n\nint helper(int x)\n{\n\treturn x + 2;\n}\n' > src/main.c && GIT_AUTHOR_NAME=Zoe git commit -qam two && printf 'top\n' | cat > new && echo "helper later" >> docs/read.me

## grep

    $ git grep helper; git grep -n helper -- src; git grep -i -c helper; git grep -l helper; git grep -L helper; git grep -h -w HELPER; git grep nothing
    Binary file bin matches
    docs/read.me:Call helper with care.
    docs/read.me:helper later
    src/main.c:	return helper(1);
    src/main.c:int helper(int x)
    src/main.c:3:	return helper(1);
    src/main.c:6:int helper(int x)
    bin:1
    docs/read.me:3
    src/main.c:2
    bin
    docs/read.me
    src/main.c
    HELPER is a macro.
    [1]
    $ git grep -n -e helper --and -e return; git grep -e care --or -e macro; git grep --all-match -l -e care -e macro; git grep --not -e helper -- docs; git grep -v helper docs
    src/main.c:3:	return helper(1);
    docs/read.me:Call helper with care.
    docs/read.me:HELPER is a macro.
    docs/read.me
    docs/read.me:HELPER is a macro.
    docs/read.me:foo.bar
    docs/read.me:HELPER is a macro.
    docs/read.me:foo.bar
    $ git grep -F foo.bar; git grep 'fo\{2\}'; git grep -E '(foo|macro)'; git grep -P '\bma\w+o\b'; git grep -o -E 'h[a-z]+r'; git grep --column -n helper docs
    docs/read.me:foo.bar
    docs/read.me:foo.bar
    docs/read.me:HELPER is a macro.
    docs/read.me:foo.bar
    docs/read.me:HELPER is a macro.
    Binary file bin matches
    docs/read.me:helper
    docs/read.me:helper
    src/main.c:helper
    src/main.c:helper
    docs/read.me:1:6:Call helper with care.
    docs/read.me:4:1:helper later
    $ git grep -C1 return; git grep -A1 -B1 -n 'x + 2'; git grep -p return; git grep -W 'x + 2'; git grep --heading --break -n helper docs src; git grep -m1 helper src
    src/main.c-{
    src/main.c:	return helper(1);
    src/main.c-}
    --
    src/main.c-{
    src/main.c:	return x + 2;
    src/main.c-}
    src/main.c-7-{
    src/main.c:8:	return x + 2;
    src/main.c-9-}
    src/main.c=int main(void)
    src/main.c:	return helper(1);
    src/main.c=int helper(int x)
    src/main.c:	return x + 2;
    src/main.c=int helper(int x)
    src/main.c-{
    src/main.c:	return x + 2;
    src/main.c-}
    docs/read.me
    1:Call helper with care.
    4:helper later

    src/main.c
    3:	return helper(1);
    6:int helper(int x)
    src/main.c:	return helper(1);
    $ git grep helper HEAD~1 -- docs; git grep --cached later; git grep --untracked top; git grep --no-index helper docs; git grep -a helper bin; git grep -I helper bin; git grep -q helper
    HEAD~1:docs/read.me:Call helper with care.
    new:top
    docs/read.me:Call helper with care.
    docs/read.me:helper later
    bin:helper\0
    $ git grep --max-depth 0 helper; git grep --color=always -n helper docs; git grep -z -l helper; cd docs && git grep -n main; git grep --full-name helper; git grep main -- ..; cd ..; git grep '\('
    Binary file bin matches
    \e[35mdocs/read.me\e[m\e[36m:\e[m\e[32m1\e[m\e[36m:\e[mCall \e[1;31mhelper\e[m with care.
    \e[35mdocs/read.me\e[m\e[36m:\e[m\e[32m4\e[m\e[36m:\e[m\e[1;31mhelper\e[m later
    bin\0docs/read.me\0src/main.c\0docs/read.me:Call helper with care.
    docs/read.me:helper later
    ../src/main.c:int main(void)
    fatal: command line, '\(': Unmatched ( or \(
    [128]

## blame

    $ git blame src/main.c; git blame -s -L 7,8 src/main.c; git blame -L '/helper(int/,+2' -e src/main.c; git blame -L :helper src/main.c; git blame -l -n -f --date=short HEAD~1 -- src/main.c
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 1) int main(void)
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 2) {
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 3) 	return helper(1);
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 4) }
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 5) 
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 6) int helper(int x)
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 7) {
    20815077 (Zoe 2023-11-14 23:17:20 +0100 8) 	return x + 2;
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 9) }
    ^3b7d67d 7) {
    20815077 8) 	return x + 2;
    ^3b7d67d (<ada@example.com> 2023-11-14 23:16:20 +0100 6) int helper(int x)
    ^3b7d67d (<ada@example.com> 2023-11-14 23:16:20 +0100 7) {
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 6) int helper(int x)
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 7) {
    20815077 (Zoe 2023-11-14 23:17:20 +0100 8) 	return x + 2;
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 9) }
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 1 (Ada 2023-11-14 1) int main(void)
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 2 (Ada 2023-11-14 2) {
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 3 (Ada 2023-11-14 3) 	return helper(1);
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 4 (Ada 2023-11-14 4) }
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 5 (Ada 2023-11-14 5) 
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 6 (Ada 2023-11-14 6) int helper(int x)
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 7 (Ada 2023-11-14 7) {
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 8 (Ada 2023-11-14 8) 	return x + 1;
    ^3b7d67dcceb4b3ffe7fad62497b3068a7c948a4 src/main.c 9 (Ada 2023-11-14 9) }
    $ git blame -s docs/read.me; git blame -p -L8,8 src/main.c; git blame --line-porcelain -L8,8 src/main.c; git blame --incremental -L1,2 src/main.c; git annotate -L8,8 src/main.c; git blame --abbrev=5 --root -L1,1 src/main.c
    ^3b7d67d 1) Call helper with care.
    ^3b7d67d 2) HELPER is a macro.
    ^3b7d67d 3) foo.bar
    00000000 4) helper later
    20815077ce7e4c0806ab9b96d8ada98a2082ff29 8 8 1
    author Zoe
    author-mail <ada@example.com>
    author-time 1700000240
    author-tz +0100
    committer Grace
    committer-mail <grace@example.com>
    committer-time 1700000240
    committer-tz +0100
    summary two
    previous 3b7d67dcceb4b3ffe7fad62497b3068a7c948a45 src/main.c
    filename src/main.c
    		return x + 2;
    20815077ce7e4c0806ab9b96d8ada98a2082ff29 8 8 1
    author Zoe
    author-mail <ada@example.com>
    author-time 1700000240
    author-tz +0100
    committer Grace
    committer-mail <grace@example.com>
    committer-time 1700000240
    committer-tz +0100
    summary two
    previous 3b7d67dcceb4b3ffe7fad62497b3068a7c948a45 src/main.c
    filename src/main.c
    		return x + 2;
    3b7d67dcceb4b3ffe7fad62497b3068a7c948a45 1 1 2
    author Ada
    author-mail <ada@example.com>
    author-time 1700000180
    author-tz +0100
    committer Grace
    committer-mail <grace@example.com>
    committer-time 1700000180
    committer-tz +0100
    summary one
    boundary
    filename src/main.c
    2081507	(       Zoe	2023-11-14 23:17:20 +0100	8)	return x + 2;
    3b7d6 (Ada 2023-11-14 23:16:20 +0100 1) int main(void)
    $ git blame nothing; git blame -L 50,60 src/main.c; git blame --ignore-rev HEAD src/main.c -L8,8; git blame --reverse HEAD~1..HEAD -L8,8 src/main.c; git blame --since=1700000100 -L7,8 src/main.c; git blame -c -L8,8 src/main.c
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 8) 	return x + 2;
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 8) 	return x + 1;
    ^3b7d67d (Ada 2023-11-14 23:16:20 +0100 7) {
    20815077 (Zoe 2023-11-14 23:17:20 +0100 8) 	return x + 2;
    2081507	(       Zoe	2023-11-14 23:17:20 +0100	8)	return x + 2;
    fatal: no such path 'nothing' in HEAD
    fatal: file src/main.c has only 9 lines
    $ git checkout -q docs && git mv src/main.c src/other.c && printf '\nint main(void)\n{\n\treturn helper(1);\n}\n' > src/new.c && git add . && git commit -qm moved && git blame -s src/other.c; git blame -M -C -C -s src/new.c; git blame -w --show-name -s src/other.c -L1,2
    ^3b7d67d src/main.c 1) int main(void)
    ^3b7d67d src/main.c 2) {
    ^3b7d67d src/main.c 3) 	return helper(1);
    ^3b7d67d src/main.c 4) }
    ^3b7d67d src/main.c 5) 
    ^3b7d67d src/main.c 6) int helper(int x)
    ^3b7d67d src/main.c 7) {
    20815077 src/main.c 8) 	return x + 2;
    ^3b7d67d src/main.c 9) }
    bcbd2d95 src/new.c  1) 
    ^3b7d67d src/main.c 2) int main(void)
    ^3b7d67d src/main.c 3) {
    ^3b7d67d src/main.c 4) 	return helper(1);
    ^3b7d67d src/main.c 5) }
    ^3b7d67d src/main.c 1) int main(void)
    ^3b7d67d src/main.c 2) {

## bisect

    $ git switch -q -c long && echo 1 > n && git add . && git commit -qm c1 && echo 2 > n && git commit -qam c2 && echo 3 > n && git commit -qam c3 && echo 4 > n && git commit -qam c4 && echo 5 > n && git commit -qam c5 && echo 6 > n && git commit -qam c6
    $ git bisect start; git bisect bad; git bisect good HEAD~6; git status; git bisect log; git bisect good; git bisect visualize --oneline; git bisect skip; git bisect bad; git bisect bad
    status: waiting for both 'good' and 'bad' commits
    status: waiting for 'good' commit(s), 'bad' commit known
    Bisecting: 2 revisions left to test after this (roughly 2 steps)
    [f52b55aabb173f670388474cf760b256cd6f7964] c3
    HEAD detached at f52b55a
    You are currently bisecting, started from branch 'long'.
      (use "git bisect reset" to get back to the original branch)

    nothing to commit, working tree clean
    git bisect start
    # status: waiting for both 'good' and 'bad' commits
    # bad: [59c054254725a8b4ed15f2d84053b3bb583437fd] c6
    git bisect bad 59c054254725a8b4ed15f2d84053b3bb583437fd
    # status: waiting for 'good' commit(s), 'bad' commit known
    # good: [bcbd2d95a162f2227b9f162884dfe2a1dbb040c5] moved
    git bisect good bcbd2d95a162f2227b9f162884dfe2a1dbb040c5
    Bisecting: 0 revisions left to test after this (roughly 1 step)
    [0cee66074e86f9c17f7caafcaf869b2feec5c516] c5
    59c0542 c6
    0cee660 c5
    48668d8 c4
    Bisecting: 0 revisions left to test after this (roughly 1 step)
    [48668d8e6e4cd15579fd37b969b3d9aba1100759] c4
    48668d8e6e4cd15579fd37b969b3d9aba1100759 is the first 'bad' commit
    commit 48668d8e6e4cd15579fd37b969b3d9aba1100759
    Author: Ada <ada@example.com>
    Date:   Wed Nov 15 00:25:20 2023 +0100

        c4

     n | 2 +-
     1 file changed, 1 insertion(+), 1 deletion(-)
    48668d8e6e4cd15579fd37b969b3d9aba1100759 is the first 'bad' commit
    commit 48668d8e6e4cd15579fd37b969b3d9aba1100759
    Author: Ada <ada@example.com>
    Date:   Wed Nov 15 00:25:20 2023 +0100

        c4

     n | 2 +-
     1 file changed, 1 insertion(+), 1 deletion(-)
    $ git bisect reset; git bisect start HEAD HEAD~5; git bisect log; git bisect reset; git bisect log; git bisect good
    Bisecting: 2 revisions left to test after this (roughly 1 step)
    [f52b55aabb173f670388474cf760b256cd6f7964] c3
    # bad: [59c054254725a8b4ed15f2d84053b3bb583437fd] c6
    # good: [b53f7a23b67411b4f4c5e8aa96d2c4dacb9f1bc2] c1
    git bisect start 'HEAD' 'HEAD~5'
    Previous HEAD position was 48668d8 c4
    Switched to branch 'long'
    Previous HEAD position was f52b55a c3
    Switched to branch 'long'
    error: We are not bisecting.
    You need to start by "git bisect start"
    [1]
    $ git bisect start --term-old=fast --term-new=slow --no-checkout HEAD HEAD~4; git bisect terms; git bisect fast; git bisect nonsense; git bisect replay nowhere; git bisect reset main; git rev-list --bisect HEAD ^HEAD~2; git rev-list --bisect-all long ^main; git rev-list --bisect-vars long ^main
    Bisecting: 1 revision left to test after this (roughly 1 step)
    [48668d8e6e4cd15579fd37b969b3d9aba1100759] c4
    Your current terms are 'fast' for the old state
    and 'slow' for the new state.
    Bisecting: 0 revisions left to test after this (roughly 0 steps)
    [0cee66074e86f9c17f7caafcaf869b2feec5c516] c5
    0cee66074e86f9c17f7caafcaf869b2feec5c516
    f52b55aabb173f670388474cf760b256cd6f7964 (dist=3)
    48668d8e6e4cd15579fd37b969b3d9aba1100759 (dist=2)
    77ec88e79b048ff49536375d1a33a4fec7fabbed (dist=2)
    0cee66074e86f9c17f7caafcaf869b2feec5c516 (dist=1)
    b53f7a23b67411b4f4c5e8aa96d2c4dacb9f1bc2 (dist=1)
    59c054254725a8b4ed15f2d84053b3bb583437fd (HEAD -> long, dist=0)
    bisect_rev='f52b55aabb173f670388474cf760b256cd6f7964'
    bisect_nr=2
    bisect_good=2
    bisect_bad=2
    bisect_all=6
    bisect_steps=2
    error: Invalid command: you're currently in a slow/fast bisect
    fatal: unknown command: 'nonsense'

    usage: git bisect start [--term-(bad|new)=<term-new> --term-(good|old)=<term-old>]
                            [--no-checkout] [--first-parent] [--reset-when-found[=<where>]] [<bad> [<good>...]] [--] [<pathspec>...]
       or: git bisect (bad|new|<term-new>) [<rev>]
       or: git bisect (good|old|<term-old>) [<rev>...]
       or: git bisect terms [--term-(good|old) | --term-(bad|new)]
       or: git bisect skip [(<rev>|<range>)...]
       or: git bisect next
       or: git bisect reset [<commit>]
       or: git bisect (visualize|view)
       or: git bisect replay <logfile>
       or: git bisect log
       or: git bisect run [--reset-when-found[=<where>]] <cmd> [<arg>...]
       or: git bisect help

    error: cannot read file 'nowhere' for replaying

## Branches side by side

    $ git switch -q -c one main && git commit -q --allow-empty -m o1 && git switch -q -c two main && git commit -q --allow-empty -m t1 && git show-branch one two main; git show-branch --all --sha1-name; git show-branch --merge-base one two; git show-branch --independent one two main; git show-branch -g=2 two; git show-branch --topics main one two
    ! [one] o1
     * [two] t1
      ! [main] moved
    ---
     *  [two] t1
    +   [one] o1
    +*+ [main] moved
    ! [long] c6
     ! [main] moved
      ! [one] o1
       * [two] t1
    ----
       * [6ec50d6] t1
      +  [9837be3] o1
    +    [59c0542] c6
    +    [0cee660] c5
    +    [48668d8] c4
    +    [f52b55a] c3
    +    [77ec88e] c2
    +    [b53f7a2] c1
    +++* [bcbd2d9] moved
    bcbd2d95a162f2227b9f162884dfe2a1dbb040c5
    9837be39df80d6f1b6661bf4bd9953c14c080c05
    6ec50d6d12164d7ce6a6251eed4bb410fe32b490
    ! [main] moved
     ! [one] o1
      * [two] t1
    ---
      * [two] t1
     +  [one] o1
    ++* [main] moved
    error: unrecognized reflog param '=2'
    $ git last-modified; git last-modified -r -- src; git last-modified --show-trees HEAD~1
    bcbd2d95a162f2227b9f162884dfe2a1dbb040c5	new
    bcbd2d95a162f2227b9f162884dfe2a1dbb040c5	src
    3b7d67dcceb4b3ffe7fad62497b3068a7c948a45	bin
    3b7d67dcceb4b3ffe7fad62497b3068a7c948a45	docs
    bcbd2d95a162f2227b9f162884dfe2a1dbb040c5	src/other.c
    bcbd2d95a162f2227b9f162884dfe2a1dbb040c5	src/new.c
    bcbd2d95a162f2227b9f162884dfe2a1dbb040c5	new
    bcbd2d95a162f2227b9f162884dfe2a1dbb040c5	src
    3b7d67dcceb4b3ffe7fad62497b3068a7c948a45	bin
    3b7d67dcceb4b3ffe7fad62497b3068a7c948a45	docs
