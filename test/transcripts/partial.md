# A part of the history

<!-- only: disk memory -->

    $ git init -q -b main o && cd o && git config set uploadpack.allowFilter true && git config set uploadpack.allowAnySHA1InWant true && mkdir d && echo 1 > a && seq 500 > d/big && git add . && GIT_COMMITTER_DATE=@1600000000 git commit -qm one && echo 2 > a && GIT_COMMITTER_DATE=@1610000000 git commit -qam two && git tag -a -m v v1 && echo 3 > d/c && git add . && git commit -qm three && git branch side HEAD~1 && cd ..

## Lists

    $ cd o && git rev-list --objects --filter=blob:none HEAD; git rev-list --objects --filter=blob:limit=1k HEAD | wc; git rev-list --objects --filter=tree:1 HEAD | wc; git rev-list --objects --filter=object:type=commit HEAD | wc; git rev-list --objects --filter=object:type=blob --filter-provided-objects HEAD | wc; git rev-list --objects --filter=sparse:oid=HEAD:a HEAD | wc
    b02cf089c036ba68f75be01486ad3ca1ca4bf12c
    5e17e336c6bccba4138ba670113927e77aacc631
    c2bfbb8e5970809a81b01f368a8f2f9f7056cd74
    9b334f47417fdc56cda87dae73e316f1e9be2a91 
    c5167158d62faf2cbd923051802ca86f9c8a19f5 d
    098509fd58534ba29a9d6f34f6f16f408d4dddfb 
    8416f5cedf07c5b96c4e33275d9c476a42c8e7f4 d
    a66fcd523bf8d3c81fc13e72ffe7de951605ea48 
    11
    6
    3
    4
    8
    $ git rev-list --objects --filter=combine:blob:none+tree:2 HEAD; git rev-list --objects --filter=blob:none --filter=tree:2 --filter-print-omitted HEAD | sort; git rev-list --objects --filter=nonsense HEAD; git rev-list --objects --filter=tree:x HEAD; git rev-list --filter=blob:none HEAD; git rev-list --objects --no-filter HEAD | wc; cd ..
    b02cf089c036ba68f75be01486ad3ca1ca4bf12c
    5e17e336c6bccba4138ba670113927e77aacc631
    c2bfbb8e5970809a81b01f368a8f2f9f7056cd74
    9b334f47417fdc56cda87dae73e316f1e9be2a91 
    c5167158d62faf2cbd923051802ca86f9c8a19f5 d
    098509fd58534ba29a9d6f34f6f16f408d4dddfb 
    8416f5cedf07c5b96c4e33275d9c476a42c8e7f4 d
    a66fcd523bf8d3c81fc13e72ffe7de951605ea48 
    098509fd58534ba29a9d6f34f6f16f408d4dddfb 
    5e17e336c6bccba4138ba670113927e77aacc631
    8416f5cedf07c5b96c4e33275d9c476a42c8e7f4 d
    9b334f47417fdc56cda87dae73e316f1e9be2a91 
    a66fcd523bf8d3c81fc13e72ffe7de951605ea48 
    b02cf089c036ba68f75be01486ad3ca1ca4bf12c
    c2bfbb8e5970809a81b01f368a8f2f9f7056cd74
    c5167158d62faf2cbd923051802ca86f9c8a19f5 d
    ~00750edc07d6415dcc07ae0351e9397b0222b7ba
    ~0cfbf08886fca9a91cb753ec8734c84fcbe52c9f
    ~3f1dcfc7b72ec7dc3560e02f8ee2c2b80dbaf609
    ~d00491fd7e5bb6fa28c517a0bb32b8b506539d4d
    12
    fatal: invalid filter-spec 'nonsense'
    fatal: expected 'tree:<depth>'
    fatal: object filtering requires --objects

## Shallow

    $ git clone -q --depth=1 file://$PWD/o s; git -C s log --format='%s %d'; cat s/.git/shallow; git -C s fetch -q --depth=2; git -C s log --format=%s; git -C s fetch --unshallow -q; git -C s log --format=%s; git clone -q --shallow-since=@1605000000 file://$PWD/o since; git -C since log --format=%s; git clone -q --shallow-exclude=v1 file://$PWD/o ex; git -C ex log --format=%s; git -C ex fsck
    three  (grafted, HEAD -> main, origin/main, origin/HEAD)
    b02cf089c036ba68f75be01486ad3ca1ca4bf12c
    three
    two
    three
    two
    one
    three
    two
    three
    $ git -c protocol.version=0 clone -q --depth=1 file://$PWD/o s0; git -C s0 -c protocol.version=0 fetch -q --deepen=1; git -C s0 log --format=%s; git -C s0 -c protocol.version=1 fetch -q --unshallow --tags; git -C s0 log --format='%s %d'; git -C s0 commit -q --allow-empty -m local; git -C o commit -q --allow-empty -m there; git -C s0 -c protocol.version=0 fetch; git -C s0 -c protocol.version=0 ls-remote; git -C s0 -c protocol.version=0 push origin HEAD:new; git clone --reject-shallow file://$PWD/s0 no; git clone -q --depth=1 o yes
    three
    two
    three  (HEAD -> main, origin/main, origin/HEAD)
    two  (tag: v1)
    one 
    ab7dfae05a0abf1f7cdd34e980a606be5be9c473	HEAD
    ab7dfae05a0abf1f7cdd34e980a606be5be9c473	refs/heads/main
    5e17e336c6bccba4138ba670113927e77aacc631	refs/heads/side
    72ac4da7e9bdc681d33dc184cb3d383ca9a593be	refs/tags/v1
    5e17e336c6bccba4138ba670113927e77aacc631	refs/tags/v1^{}
    From file:///w/o
       b02cf08..ab7dfae  main       -> origin/main
    From file:///w/o
    To file:///w/o
     * [new branch]      HEAD -> new
    Cloning into 'no'...
    warning: --depth is ignored in local clones; use file:// instead.
    $ git -C o rev-parse HEAD^{tree} > want; git -C s0 fetch -q origin $(cat want); git -C s0 cat-file -t $(cat want); git -C s0 fetch origin 1234567890123456789012345678901234567890 2>&1 | sort; git fetch-pack --no-progress --all file://$PWD/o; git -C s fetch-pack --no-progress -k ../o refs/heads/main | wc; git upload-pack nowhere; git -C s0 fetch --negotiate-only --negotiation-tip=HEAD origin; git -C s0 fetch --refmap= -q origin main; git -C s0 fetch -q --no-tags --force origin '+refs/heads/*:refs/remotes/x/*' '^refs/heads/side'; git -C s0 branch -r
    tree
    fatal: git upload-pack: not our ref 1234567890123456789012345678901234567890
    fatal: remote error: upload-pack: not our ref 1234567890123456789012345678901234567890
    2
    adc870095ac4fbe4aef26073927dbae4ca2eda29
      origin/HEAD -> origin/main
      origin/main
      x/main
      x/new
    fatal: not a git repository (or any of the parent directories): .git
    fatal: 'nowhere' does not appear to be a git repository
