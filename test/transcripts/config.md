# Settings

<!-- only: disk memory -->

    $ git init -q -b main && git config set user.name "Some One" && git config get user.name; git config user.name; git config --get user.nothing; git config get --default=none user.nothing; git config nosection
    Some One
    Some One
    none
    error: key does not contain a section: nosection
    [1]
    $ git config set section.key 'a "quoted" value; # with signs'; git config set 'section.Sub "x".Key' ' lead'; git config set --type=bool section.flag yes; git config set --comment="why not" section.n 3k; cat .git/config
    [core]
    	repositoryformatversion = 0
    	filemode = true
    	bare = false
    	logallrefupdates = true
    [user]
    	name = Some One
    [section]
    	key = "a \"quoted\" value; # with signs"
    	flag = true
    	n = 3k # why not
    [section "Sub \"x\""]
    	Key = " lead"
    $ git config get --type=int section.n; git config get --type=bool section.flag; git config get --type=int section.key; git config --bool section.n; git config --type=path get core.nothing; git config --type=expiry-date section.key; git config --get-color '' 'bold red' | wc; git config get --type=color section.n
    3072
    true
    true
    0
    fatal: bad numeric config value 'a "quoted" value; # with signs' for 'section.key' in file .git/config: invalid unit
    error: key does not contain a section: get
    error: 'a "quoted" value; # with signs' for 'section.key' is not a valid timestamp
    fatal: bad config line 9 in file .git/config
    error: invalid color value: 3k
    fatal: bad config line 11 in file .git/config
    [128]
    $ git config set --append multi.v 1; git config set --append multi.v 2; git config get multi.v; git config get --all multi.v; git config set multi.v 3; git config set --all multi.v 3; git config --add multi.v 4; git config --replace-all multi.v 5 4; git config get --all multi.v; git config get --all --value=3 multi.v; git config unset multi.v; git config unset --all multi.v; git config unset multi.v
    2
    1
    2
    3
    5
    3
    warning: multi.v has multiple values
    error: cannot overwrite multiple values with a single value
           Use --value=<pattern>, --append or --all to change multi.v.
    warning: multi.v has multiple values
    [5]
    $ git config list --local | grep -v ^core; git config list --name-only --show-scope | grep section; git config --get-regexp 'section.*' ; git config get --all --regexp --show-names --show-origin 'section.*'; git config -z --get-regexp section
    user.name=Some One
    section.key=a "quoted" value; # with signs
    section.flag=true
    section.n=3k
    section.Sub "x".key= lead
    local	section.key
    local	section.flag
    local	section.n
    local	section.Sub "x".key
    section.key a "quoted" value; # with signs
    section.flag true
    section.n 3k
    section.Sub "x".key  lead
    file:.git/config	section.key a "quoted" value; # with signs
    file:.git/config	section.flag true
    file:.git/config	section.n 3k
    file:.git/config	section.Sub "x".key  lead
    section.key
    a "quoted" value; # with signs\0section.flag
    true\0section.n
    3k\0section.Sub "x".key
     lead\0\
    $ git config rename-section section other; git config remove-section other.sub; git config rename-section nothing x; git config --rename-section 'section.Sub "x"' other.y; cat .git/config; git config remove-section other
    [core]
    	repositoryformatversion = 0
    	filemode = true
    	bare = false
    	logallrefupdates = true
    [user]
    	name = Some One
    [other]
    	key = "a \"quoted\" value; # with signs"
    	flag = true
    	n = 3k # why not
    [other "y"]
    	Key = " lead"
    fatal: no such section: other.sub
    fatal: no such section: nothing
    $ git config set --global g.k v && cat .gitconfig; git config list --show-origin --show-scope | grep g.k; git -c g.k=w config get g.k; git -c g.flag config --bool g.flag; git --config-env=g.k=HOME config get g.k; git config --file other.cfg a.b c && cat other.cfg; git config get -f other.cfg a.b
    [g]
    	k = v
    global	file:/w/.gitconfig	g.k=v
    w
    true
    /w
    [a]
    	b = c
    c
    $ git config set include.path ../other.cfg; git config get a.b; git config get --no-includes a.b; git config set 'includeIf.gitdir:nowhere/.path' x; printf '[a]\n  b = more\n[includeIf "onbranch:main"]\npath = ../third.cfg\n' > other.cfg; printf '[c]\nd\ne = one \\\n two\n' > third.cfg; git config get a.b; git config get --type=bool c.d; git config get c.e
    c
    more
    [1]
    $ printf '[broken\n' > bad.cfg; git config list -f bad.cfg; printf '[a]\nb = "x\n' > bad.cfg; git config list -f bad.cfg; git config list -f missing.cfg; git config set 1bad.key x; git config set a.b_c x; git config get a.b c d; git config nonsense a b c d; git config list -f .git/HEAD
    fatal: bad config line 1 in file bad.cfg
    fatal: bad config line 2 in file bad.cfg
    fatal: unable to read config file 'missing.cfg': No such file or directory
    error: invalid key: a.b_c
    error: wrong number of arguments, should be 1
    error: no action specified
    fatal: bad config line 1 in file .git/HEAD
    [128]
    $ GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=env.k GIT_CONFIG_VALUE_0=v git config get env.k; GIT_CONFIG_COUNT=1 git config get env.k; GIT_CONFIG_PARAMETERS="'p.k=v'" git config get p.k; GIT_CONFIG_GLOBAL=other.cfg git config list --global
    v
    v
    a.b=more
    includeif.onbranch:main.path=../third.cfg
    error: missing config key GIT_CONFIG_KEY_0
    fatal: unable to parse command-line config
    $ git config set http.x 1; git config set http.https://example.com.x 2; git config set http.https://example.com/deep.x 3; git config --get-urlmatch http.x https://example.com/deep/er; git config get --url=https://example.com http.x; git config --get-urlmatch http https://example.com/deep; git config get --url=https://else.org http
    3
    2
    http.x 3
    http.x 1

## Aliases

    $ git config set alias.st 'status -s'; git st; git config set alias.both '!echo shell "$@" #'; git config set alias.loop loop; git loop; git config set alias.args 'log -1 --format="%h a b"'; git args; git st --nonsense; git help st; git statsu; git config set help.autocorrect immediate; git statsu -s
    ?? .gitconfig
    ?? bad.cfg
    ?? other.cfg
    ?? third.cfg
    'st' is aliased to 'status -s'
    ?? .gitconfig
    ?? bad.cfg
    ?? other.cfg
    ?? third.cfg
    fatal: recursive alias: loop
    fatal: your current branch 'main' does not have any commits yet
    error: unknown option `nonsense'
    usage: git status [<options>] [--] [<pathspec>...]

        -v, --[no-]verbose    be verbose
        -s, --[no-]short      show status concisely
        -b, --[no-]branch     show branch information
        --[no-]show-stash     show stash information
        --[no-]ahead-behind   compute full ahead/behind values
        --[no-]porcelain[=<version>]
                              machine-readable output
        --[no-]long           show status in long format (default)
        -z, --[no-]null       terminate entries with NUL
        -u, --[no-]untracked-files[=<mode>]
                              show untracked files, optional modes: all, normal, no. (Default: all)
        --[no-]ignored[=<mode>]
                              show ignored files, optional modes: traditional, matching, no. (Default: traditional)
        --[no-]ignore-submodules[=<when>]
                              ignore changes to submodules, optional when: all, dirty, untracked. (Default: all)
        --[no-]column[=<style>]
                              list untracked files in columns
        --no-renames          do not detect renames
        --renames             opposite of --no-renames
        -M, --find-renames[=<n>]
                              detect renames, optionally set similarity index

    git: 'statsu' is not a git command. See 'git --help'.

    The most similar command is
    	status
    WARNING: You called a Git command named 'statsu', which does not exist.
    Continuing under the assumption that you meant 'status'.
    $ git -C nowhere status; git --no-pager -p version; git --nonsense; git -c x status; git --git-dir=.git --work-tree=. rev-parse --show-toplevel; git --bare status; git --literal-pathspecs ls-files 'a*'; git --list-cmds=parseopt | wc; git help -g | wc; git -h | wc
    git version VERSION
    /w
    0
    21
    47
    fatal: cannot change to 'nowhere': No such file or directory
    unknown option: --nonsense
    usage: git [-v | --version] [-h | --help] [-C <path>] [-c <name>=<value>]
               [--exec-path[=<path>]] [--html-path] [--man-path] [--info-path]
               [-p | --paginate | -P | --no-pager] [--no-replace-objects] [--no-lazy-fetch]
               [--no-optional-locks] [--no-advice] [--bare] [--git-dir=<path>]
               [--work-tree=<path>] [--namespace=<name>] [--config-env=<name>=<envvar>]
               <command> [<args>]
    error: key does not contain a section: x
    fatal: unable to parse command-line config
    fatal: not a git repository: '/w'
