# Objects on demand

<!-- only: disk -->

    $ git init -q -b main o && cd o && git config set uploadpack.allowFilter true && git config set uploadpack.allowAnySHA1InWant true && mkdir d && echo 1 > a && seq 500 > d/big && git add . && GIT_COMMITTER_DATE=@1600000000 git commit -qm one && echo 2 > a && GIT_COMMITTER_DATE=@1610000000 git commit -qam two && git tag -a -m v v1 && echo 3 > d/c && git add . && git commit -qm three && git branch side HEAD~1 && cd ..

    $ git clone -q --filter=blob:none --no-checkout file://$PWD/o p; cd p; git config get remote.origin.partialclonefilter; git rev-list --objects --missing=print --all | grep '?' | sort; git cat-file -p HEAD:a; git rev-list --objects --missing=print --all | grep '?' | sort; git checkout -q; ls; git status -s; git rev-list --objects --missing=print --all | wc; git backfill; git rev-list --objects --missing=print --all | grep '?' | wc
    blob:none
    ?00750edc07d6415dcc07ae0351e9397b0222b7ba
    ?0cfbf08886fca9a91cb753ec8734c84fcbe52c9f
    ?3f1dcfc7b72ec7dc3560e02f8ee2c2b80dbaf609
    ?d00491fd7e5bb6fa28c517a0bb32b8b506539d4d
    2
    ?00750edc07d6415dcc07ae0351e9397b0222b7ba
    ?3f1dcfc7b72ec7dc3560e02f8ee2c2b80dbaf609
    ?d00491fd7e5bb6fa28c517a0bb32b8b506539d4d
    .git
    a
    d
    13
    0
    $ GIT_NO_LAZY_FETCH=1 git cat-file -e HEAD:a; git fetch -q --refetch --filter=tree:0; git config get remote.origin.partialclonefilter; git gc -q; git fsck; git log --stat --format=%s -2; git -c remote.origin.promisor=false fetch -q; git repack -a -d -q --filter=blob:none; cd ..
    blob:none
    three

     d/c | 1 +
     1 file changed, 1 insertion(+)
    two

     a | 2 +-
     1 file changed, 1 insertion(+), 1 deletion(-)
