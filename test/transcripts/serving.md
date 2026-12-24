# What a server decides

<!-- only: disk reftable -->

    $ git init -q --bare s; git clone -q s c; cd c; git switch -q -c main; echo 1 > a; git add a; git commit -qm one; git push -q origin main; cd ..
    warning: You appear to have cloned an empty repository.

    $ mkdir s/hooks; printf '#!/bin/sh\necho "pre: $GIT_PUSH_OPTION_COUNT $GIT_PUSH_OPTION_0"; cat\n' > s/hooks/pre-receive; printf '#!/bin/sh\necho "update: $1 $2 $3"; test "$1" != refs/heads/bad\n' > s/hooks/update; printf '#!/bin/sh\necho "post:"; cat\n' > s/hooks/post-receive; printf '#!/bin/sh\necho "post-update: $@"\n' > s/hooks/post-update; printf '#!/bin/sh\necho "tx: $1" >> tx; cat >> tx\n' > s/hooks/reference-transaction; chmod +x s/hooks/pre-receive s/hooks/update s/hooks/post-receive s/hooks/post-update s/hooks/reference-transaction; git -C s config set receive.advertisePushOptions true; cd c; git push -o hello origin main:good main:bad; git push --atomic origin main:good2 main:bad; git push origin :good :missing; cat ../s/tx; cd ..
    tx: preparing
    0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 refs/heads/good
    tx: prepared
    0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 refs/heads/good
    tx: committed
    0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 refs/heads/good
    remote: pre: 1 hello        
    remote: 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 refs/heads/good        
    remote: 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 refs/heads/bad        
    remote: update: refs/heads/good 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3        
    remote: update: refs/heads/bad 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3        
    remote: error: hook declined to update refs/heads/bad        
    remote: post:        
    remote: 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 refs/heads/good        
    remote: post-update: refs/heads/good        
    To /w/s
     * [new branch]      main -> good
     ! [remote rejected] main -> bad (hook declined)
    error: failed to push some refs to '/w/s'
    remote: pre: 0         
    remote: 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 refs/heads/good2        
    remote: 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 refs/heads/bad        
    remote: update: refs/heads/good2 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3        
    remote: update: refs/heads/bad 0000000000000000000000000000000000000000 a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3        
    remote: error: hook declined to update refs/heads/bad        
    To /w/s
     ! [remote rejected] main -> good2 (atomic push failure)
     ! [remote rejected] main -> bad (hook declined)
    error: failed to push some refs to '/w/s'
    error: unable to delete 'missing': remote ref does not exist
    error: failed to push some refs to '/w/s'

    $ printf '#!/bin/sh\necho no; exit 1\n' > s/hooks/pre-receive; git -C c push origin main:x; rm s/hooks/pre-receive s/hooks/post-receive s/hooks/post-update s/hooks/update s/hooks/reference-transaction; cd c; echo 2 > a; git commit -qam two; git push -q origin main; git reset -q --hard HEAD~1; git push origin main; git push --force origin main; git push origin HEAD~5:x; git -C ../s config set receive.denyDeletes true; git -C ../s config set receive.denyNonFastForwards true; git push origin :main; git commit -q --amend -m again; git push -f origin main; git -C ../s config set receive.denyDeletes false; git push origin :main; cd ..
    remote: no        
    To /w/s
     ! [remote rejected] main -> x (pre-receive hook declined)
    error: failed to push some refs to '/w/s'
    To /w/s
     ! [rejected]        main -> main (non-fast-forward)
    error: failed to push some refs to '/w/s'
    hint: Updates were rejected because the tip of your current branch is behind
    hint: its remote counterpart. If you want to integrate the remote changes,
    hint: use 'git pull' before pushing again.
    hint: See the 'Note about fast-forwards' in 'git push --help' for details.
    To /w/s
     + bb2cda9...a9cccb3 main -> main (forced update)
    error: src refspec HEAD~5 does not match any
    error: failed to push some refs to '/w/s'
    remote: error: denying ref deletion for refs/heads/main        
    To /w/s
     ! [remote rejected] main (deletion prohibited)
    error: failed to push some refs to '/w/s'
    remote: error: denying non-fast-forward refs/heads/main (you should pull first)        
    To /w/s
     ! [remote rejected] main -> main (non-fast-forward)
    error: failed to push some refs to '/w/s'
    To /w/s
     - [deleted]         main

    $ git -C s config set transfer.hideRefs refs/secret; git -C c push origin main:refs/secret/x main:refs/open/x; git -C s config set receive.hideRefs refs/open; git -C c push origin main:refs/open/y; git -C c ls-remote; git -C s config set transfer.fsckObjects true; git -C s config set receive.maxInputSize 100; cd c; seq 500 > b; git add b; git commit -qm b; git push origin main:big; git -C ../s config unset receive.maxInputSize; git -C ../s config set receive.unpackLimit 1; git push -q origin main:big; git -C ../s count-objects -v | grep pack; cd ..
    a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3	refs/heads/good
    1207bc9471705eefb51f052a104025b583b7fb67	refs/open/x
    in-pack: 6
    packs: 1
    size-pack: 2
    prune-packable: 3
    To /w/s
     * [new reference]   main -> refs/open/x
     ! [remote rejected] main -> refs/secret/x (deny updating a hidden ref)
    error: failed to push some refs to '/w/s'
    To /w/s
     ! [remote rejected] main -> refs/open/y (deny updating a hidden ref)
    error: failed to push some refs to '/w/s'
    From /w/s
    remote: fatal: pack exceeds maximum allowed size        
    error: remote unpack failed: unpack-objects abnormal exit
    To /w/s
     ! [remote rejected] main -> big (unpacker error)
    error: failed to push some refs to '/w/s'

    $ git init -q -b main w; cd w; echo w > w; git add w; git commit -qm w; cd ..; git clone -q w wc; cd wc; echo x >> w; git commit -qam x; git push origin main; git -C ../w config set receive.denyCurrentBranch warn; git push origin main; git -C ../w reset -q --hard; echo y >> w; git commit -qam y; git -C ../w config set receive.denyCurrentBranch updateInstead; git push origin main; cat ../w/w; echo dirty >> ../w/w; echo z >> w; git commit -qam z; git push origin main; git -C ../w checkout -q .; mkdir ../w/.git/hooks; printf '#!/bin/sh\necho "checkout $1" >&2; git read-tree -u -m HEAD "$1"\n' > ../w/.git/hooks/push-to-checkout; chmod +x ../w/.git/hooks/push-to-checkout; git push origin main; git -C ../w status -s; cd ..
    w
    x
    y
    remote: error: refusing to update checked out branch: refs/heads/main        
    remote: error: By default, updating the current branch in a non-bare repository        
    remote: is denied, because it will make the index and work tree inconsistent        
    remote: with what you pushed, and will require 'git reset --hard' to match        
    remote: the work tree to HEAD.        
    remote: 
    remote: You can set the 'receive.denyCurrentBranch' configuration variable        
    remote: to 'ignore' or 'warn' in the remote repository to allow pushing into        
    remote: its current branch; however, this is not recommended unless you        
    remote: arranged to update its work tree to match what you pushed in some        
    remote: other way.        
    remote: 
    remote: To squelch this message and still keep the default behaviour, set        
    remote: 'receive.denyCurrentBranch' configuration variable to 'refuse'.        
    To /w/w
     ! [remote rejected] main -> main (branch is currently checked out)
    error: failed to push some refs to '/w/w'
    remote: warning: updating the current branch        
    To /w/w
       8cb77f6..50b9ed1  main -> main
    To /w/w
       50b9ed1..f776f06  main -> main
    To /w/w
     ! [remote rejected] main -> main (Working directory has unstaged changes)
    error: failed to push some refs to '/w/w'
    checkout 08fabdcefa009f9814f3f6dc7715281b2b34a49b
    To /w/w
       f776f06..08fabdc  main -> main

## Refs that a hook looks after

    $ git -C s config set receive.procReceiveRefs refs/for; git -C c push origin HEAD:refs/for/main/topic; printf '#!/bin/sh\nexec proc-receive\n' > s/hooks/proc-receive; chmod +x s/hooks/proc-receive; git -C c push -o one origin HEAD:refs/for/main/topic HEAD:refs/heads/plain; git -C c push --porcelain origin HEAD:refs/for/main/no; git -C c push origin HEAD:refs/for/main/new HEAD:refs/for/main/fall; git -C c push --atomic origin HEAD:refs/for/main/topic HEAD:refs/heads/plain2; git -C s for-each-ref
    To /w/s
    !	HEAD:refs/for/main/no	[remote rejected] (not today)
    Done
    d2a66f5117d82eef3897892509a73f8984cf2451 commit	refs/for/main/fall
    d2a66f5117d82eef3897892509a73f8984cf2451 commit	refs/heads/big
    a9cccb3c5bd5914a9f0fb2d79f1d64423d6d7ef3 commit	refs/heads/good
    d2a66f5117d82eef3897892509a73f8984cf2451 commit	refs/heads/plain
    d2a66f5117d82eef3897892509a73f8984cf2451 commit	refs/heads/plain2
    1207bc9471705eefb51f052a104025b583b7fb67 commit	refs/open/x
    remote: error: cannot find hook 'proc-receive'        
    To /w/s
     ! [remote rejected] HEAD -> refs/for/main/topic (fail to run proc-receive hook)
    error: failed to push some refs to '/w/s'
    remote: option one        
    remote: 0000000 d2a66f5 refs/for/main/topic        
    To /w/s
     * [new reference]   HEAD -> refs/pull/1/head
     * [new branch]      HEAD -> plain
    remote: 0000000 d2a66f5 refs/for/main/no        
    error: failed to push some refs to '/w/s'
    remote: 0000000 d2a66f5 refs/for/main/new        
    remote: 0000000 d2a66f5 refs/for/main/fall        
    To /w/s
     * [new branch]      HEAD -> one
       d2a66f5..0000000  HEAD -> two
     * [new reference]   HEAD -> refs/for/main/fall
    remote: 0000000 d2a66f5 refs/for/main/topic        
    To /w/s
     * [new reference]   HEAD -> refs/pull/1/head
     * [new branch]      HEAD -> plain2
