# Arguments that are not quite right

    $ git init -q -b main; mkdir d; seq 3 > a; cp a d/b; git add .; git commit -qm one; seq 5 > a; git commit -qam two; git tag -m v v1

A dash alone is a name for some commands, and an option that nobody knows for others.

    $ git switch -q -c topic; git switch -q -; git log -
    fatal: unrecognized argument: -
    [128]
    $ git log - HEAD; git rev-list - 2>&1 | head -1; git show -; git format-patch -
    usage: git rev-list [<options>] <commit>... [--] [<path>...]
    fatal: unrecognized argument: -
    fatal: unrecognized argument: -
    fatal: unrecognized argument: -
    [128]

    $ git log - nope; git log --end-of-options -; git log --oneline -- -
    fatal: ambiguous argument 'nope': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    fatal: option '-' must come before non-option arguments
    $ git shortlog - HEAD 2>&1 | head -1; git diff - 2>&1 | head -1; git diff HEAD - 2>&1 | head -1; git bundle create x -
    error: unrecognized argument: -
    error: invalid option: -
    usage: git diff [<options>] [<commit>] [--] [<path>...]
    error: unrecognized argument: -
    [1]

    $ git reset --hard -; git reset - HEAD~1; git reset - -- d; git cherry-pick HEAD - 2>&1 | head -1; git blame -s - a; git log --oneline
    usage: git cherry-pick [--edit] [-n] [-m <parent-number>] [-s] [-x] [--ff]
    ^ec1972b 1) 1
    ^ec1972b 2) 2
    ^ec1972b 3) 3
    a61a0304 4) 4
    a61a0304 5) 5
    a61a030 two
    ec1972b one
    fatal: option '-' must come before non-option arguments
    fatal: option '-' must come before non-option arguments
    fatal: Failed to resolve '-' as a valid tree.

Switches that were run together, and names that say nothing.

    $ git rm -r-r a 2>&1 | head -1; git rm -r--cached a 2>&1 | head -1; git tag -l-l 2>&1 | head -1; git ls-files -s- 2>&1 | head -1; git branch -mé a b 2>&1 | head -1; git branch --=x 2>&1 | head -1
    error: unknown option `r'
    error: unknown option `-cached'
    error: unknown option `l'
    error: unknown option `'
    error: unknown non-ascii option in string: `-é'
    error: ambiguous option: =x (could be --recurse-submodules or --format)

    $ git cherry-pick --foo ''; git ls-files ':(attr:a]b)x' ''; git column --mode=colum --width=4x
    fatal: bad revision ''
    fatal: empty string is not a valid pathspec. please use . instead if you meant to match all paths
    error: unsupported option 'colum'
    [129]
    $ git branch --format='%(refname'; git tag -l --format='%(refname'; git for-each-ref --format='%(refname' --count=1 2>&1 | head -1
    error: malformed format string %(refname
    error: malformed format string %(refname
    fatal: unable to parse format string
    error: malformed format string %(refname
    fatal: unable to parse format string

    $ git grep -P '(?<'; git grep -P 'a{2,1}'; git grep -P '['
    fatal: command line, '(?<': subpattern name expected
    fatal: command line, 'a{2,1}': numbers out of order in {} quantifier
    fatal: command line, '[': missing terminating ] for character class
    [128]
    $ git fetch --depth=2x .; git fetch --depth=x .; git fetch --depth=0 .
    fatal: transport: invalid depth option '2x'
    fatal: depth x is not a positive number
    fatal: depth 0 is not a positive number
    [128]
    $ git stash push a -- d; git stash push -- nope; git stash push -- -- nope
    error: pathspec ':(prefix:0)--' did not match any file(s) known to git
    Did you forget to 'git add'?
    error: pathspec ':(prefix:0)nope' did not match any file(s) known to git
    Did you forget to 'git add'?
    error: pathspec ':(prefix:0)--' did not match any file(s) known to git
    error: pathspec ':(prefix:0)nope' did not match any file(s) known to git
    Did you forget to 'git add'?
    [128]

More than a revision needs.

    $ git rev-parse 'HEAD^{}}' 'HEAD^{commit}x}' 'HEAD^{tree}}' 'main@{0}}'; git reflog 'main@{1}x}'
    a61a030417c34a9f6c2f8ac501829ba54ebf325d
    a61a030417c34a9f6c2f8ac501829ba54ebf325d
    3194fec683c364de2ba54dbcf3b70363110696a6
    a61a030417c34a9f6c2f8ac501829ba54ebf325d
    ec1972b main@{1}: commit (initial): one
    warning: log for 'main' only goes back to Tue, 14 Nov 2023 23:16:20 +0100
    $ git rev-parse '@{-1x}'
    @{-1x}
    fatal: ambiguous argument '@{-1x}': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]
    $ git rev-parse '@{-0}'
    @{-0}
    fatal: ambiguous argument '@{-0}': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]
    $ git rev-parse 'HEAD^{/two}}'
    HEAD^{/two}}
    fatal: ambiguous argument 'HEAD^{/two}}': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]
    $ git rev-parse 'HEAD^{commitx}'
    HEAD^{commitx}
    fatal: ambiguous argument 'HEAD^{commitx}': unknown revision or path not in the working tree.
    Use '--' to separate paths from revisions, like this:
    'git <command> [<revision>...] -- [<file>...]'
    [128]

A colon alone means everything, also next to other paths.

    $ git ls-files : d; git ls-files d : ':!d'; git log --oneline -- : d/b; git commit -m three : a
    a
    d/b
    a
    a61a030 two
    ec1972b one
    On branch main
    nothing to commit, working tree clean
    [1]

Dates in a format of one's own.

    $ git log -1 --format=%ad --date='format:%-d.%-m.%y %-H:%M|%5d|%_5d|%-5d|%05e|%^a %^B|%#p|%Ey %Od %Ed|%E%|%5%|%q|%-j|%12F|%s'
    14.11.23 23:17|00014|   14|   14|00014|TUE NOVEMBER|pm|23 14 %Ed|%|    %|%q|318|  2023-11-14|1700000240

A path in a commit is written in one way only.

    $ git rev-parse main:d//b
    main:d//b
    fatal: path 'd//b' exists on disk, but not in 'main'
    [128]
    $ git rev-parse main:/d
    main:/d
    fatal: path '/d' does not exist in 'main'
    [128]
    $ git rev-parse main:d/ main:./d/b main:; git ls-tree --name-only main d//b
    47bc2e86f0644545158f53b4a8d1c6ff882b5a7a
    01e79c32a8c99c557f0757da7cb6d65b3414466d
    3194fec683c364de2ba54dbcf3b70363110696a6
    d/b

Lines for the index may name the kind of the object, as `ls-tree` prints it.

    $ git ls-tree -r main | git update-index --index-info; git ls-files -s | sed 's/^/x/' | git update-index --index-info
    fatal: malformed index info x100644 8a1218a1024a212bb3db30becd860315f9f3ac52 0	a
    [128]
    $ git ls-files -s a | sed 's/^100644 /100755 odd words /' | git update-index --index-info; git ls-files -s a; git reset -q
    100755 8a1218a1024a212bb3db30becd860315f9f3ac52 0	a

Numbers too large to be meant, and formats that miss a part.

    $ git log -99999999999; git log --skip=2147483648; git log --min-parents=-99999999999; git tag -n-3; git tag -n99999999999; git grep -A 99999999999 a
    fatal: '99999999999': not an integer
    fatal: '2147483648': not an integer
    fatal: '-99999999999': not an integer
    fatal: positive value expected contents:lines=-3
    error: value 99999999999 for switch `n' not in range [-2147483648,2147483647]
    error: value 99999999999 for switch `A' not in range [0,4294967295]
    [129]
    $ git log -1 --date=format; git log -1 --date=format-localx; git blame --date=format a; git for-each-ref --format='%(authordate:format)'
    fatal: date format missing colon separator: format
    fatal: date format missing colon separator: format-localx
    fatal: date format missing colon separator: format
    fatal: date format missing colon separator: format
    [128]

A push without a remote: a place that is certainly elsewhere gets the current branch.

    $ git push nowhere/x; git push nowhere; git push d/e/; git push nowhere/ ; git -c push.default=upstream push nowhere/x
    fatal: 'nowhere/x' does not appear to be a git repository
    fatal: Could not read from remote repository.

    Please make sure you have the correct access rights
    and the repository exists.
    fatal: The current branch main has no upstream branch.
    To push the current branch and set the remote as upstream, use

        git push --set-upstream nowhere main

    To have this happen automatically for branches without a tracking
    upstream, see 'push.autoSetupRemote' in 'git help config'.

    fatal: 'd/e/' does not appear to be a git repository
    fatal: Could not read from remote repository.

    Please make sure you have the correct access rights
    and the repository exists.
    fatal: The current branch main has no upstream branch.
    To push the current branch and set the remote as upstream, use

        git push --set-upstream nowhere/ main

    To have this happen automatically for branches without a tracking
    upstream, see 'push.autoSetupRemote' in 'git help config'.

    fatal: You are pushing to remote 'nowhere/x', which is not the upstream of
    your current branch 'main', without telling me what to push
    to update which remote branch.
    [128]
