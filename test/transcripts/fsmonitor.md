# Watching the files

<!-- only: disk -->

    $ git init -q -b main; mkdir d; echo 1 > a; echo 2 > d/b; git add .; git commit -qm one; mkdir -p .git/hooks; printf '#!/bin/sh\necho "$@" | cut -c1 >> asked; printf "t%%s\\0" "$(wc -l < asked)"; cat changed 2>/dev/null | tr "\\n" "\\0"\n' > .git/hooks/monitor; chmod +x .git/hooks/monitor; echo asked > .gitignore; echo changed >> .gitignore; git config set core.fsmonitor .git/hooks/monitor; git status -s; cat asked | wc; git ls-files -f; echo 11 > a; git status -s; git ls-files -f; echo a > changed; git status -s; echo d/ >> changed; echo 22 > d/b; git status -s; echo n > d/n; git status -s; git add .; git ls-files -f; git commit -qm two; git update-index --fsmonitor-valid a; git update-index --no-fsmonitor-valid d/b; git ls-files -f; git update-index --no-fsmonitor; git config set core.fsmonitorHookVersion 1; git update-index --fsmonitor; git status -s; git config set core.fsmonitor false; git status -s; git -c core.fsmonitor=nothere status -s
    ?? .gitignore
    1
    h a
    h d/b
    ?? .gitignore
    h a
    h d/b
     M a
    ?? .gitignore
     M a
     M d/b
    ?? .gitignore
     M a
     M d/b
    ?? .gitignore
    ?? d/n
    h .gitignore
    H a
    H d/b
    H d/n
    h .gitignore
    H a
    H d/b
    H d/n
    warning: core.fsmonitor is set; remove it if you really want to disable fsmonitor
    error: cannot run nothere: No such file or directory
