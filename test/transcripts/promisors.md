# Promisor remotes that name others

<!-- only: disk -->

    $ git init -q -b main work; cd work; seq 1 400 > big; echo a > small; git add .; git commit -qm one; cd ..; git clone -q --bare work server; git clone -q --bare work lop; git -C server config set uploadpack.allowFilter true; git -C server config set uploadpack.allowAnySHA1InWant true; git -C lop config set uploadpack.allowFilter true; git -C lop config set uploadpack.allowAnySHA1InWant true

    $ git -C server remote add lop file://$PWD/lop; git -C server config set remote.lop.promisor true; git -C server config set remote.lop.partialCloneFilter blob:none; git -C server config set promisor.advertise true; GIT_TRACE_PACKET=$PWD/trace git -c remote.lop.promisor=true -c remote.lop.url=file://$PWD/lop -c promisor.acceptFromServer=all clone -q --no-local --filter=blob:none server c1; grep promisor-remote trace | grep -v version | head -4 | wc; git -C c1 rev-list --objects --all --missing=print | grep '?'; cat c1/small
    1
    a

    $ git -c remote.lop.promisor=true -c remote.lop.url=file://$PWD/lop -c promisor.acceptFromServer=knownName clone -q --no-local --filter=blob:limit=1k server c2; git -C c2 rev-list --objects --all --missing=print | grep '?'; git -c remote.lop.promisor=true -c remote.lop.url=file://$PWD/other -c promisor.acceptFromServer=knownUrl clone -q --no-local --filter=blob:limit=1k server c3; git -c remote.lop.promisor=true -c promisor.acceptFromServer=knownUrl clone -q --no-local --filter=blob:limit=1k server c4; git -c promisor.acceptFromServer=none clone -q --no-local --filter=blob:limit=1k server c5; git -c promisor.acceptFromServer=bogus clone -q --no-local --filter=blob:limit=1k server c6
    warning: known remote named 'lop' but with URL 'file:///w/other' instead of 'file:///w/lop', ignoring this remote
    warning: known remote named 'lop' but with URL 'file:///w/other' instead of 'file:///w/lop', ignoring this remote
    warning: known remote named 'lop' but with URL 'file:///w/other' instead of 'file:///w/lop', ignoring this remote
    warning: unknown 'bogus' value for 'promisor.acceptfromserver' config option
    warning: unknown 'bogus' value for 'promisor.acceptfromserver' config option
    warning: unknown 'bogus' value for 'promisor.acceptfromserver' config option

    $ git -C server config set promisor.sendFields partialCloneFilter,token; git -C server config set remote.lop.token t0; git -C server config set promisor.sendFields nonsense; git -c remote.lop.promisor=true -c remote.lop.url=file://$PWD/lop -c promisor.acceptFromServer=all -c promisor.checkFields=partialCloneFilter clone -q --no-local --filter=blob:none server c7; git -C server config set promisor.sendFields partialCloneFilter; git -c remote.lop.promisor=true -c remote.lop.url=file://$PWD/lop -c promisor.acceptFromServer=all -c promisor.checkFields=partialCloneFilter clone -q --no-local --filter=blob:none server c8
    warning: unsupported field 'nonsense' in 'promisor.sendFields' config
    warning: unsupported field 'nonsense' in 'promisor.sendFields' config
