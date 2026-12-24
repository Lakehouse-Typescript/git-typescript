# Signatures

<!-- only: disk -->

A program that signs with anything and trusts itself.

    $ git init -q -b main; printf '#!/bin/sh\ncase " $* " in\n*" --verify "*) cat >/dev/null; test -e bad && { echo "[GNUPG:] BADSIG 0123456789ABCDEF Ada" >&1; exit 1; }; echo "gpg: fine" >&2; echo "[GNUPG:] GOODSIG 0123456789ABCDEF Ada"; echo "[GNUPG:] VALIDSIG 1111222233334444 2023-11-14 0 0 4 0 1 1 00 5555666677778888"; echo "[GNUPG:] TRUST_ULTIMATE";;\n*) cat >/dev/null; echo "[GNUPG:] SIG_CREATED " >&2; echo "-----BEGIN PGP SIGNATURE-----"; echo; echo "for $*" | cut -c1-20; echo "-----END PGP SIGNATURE-----";;\nesac\n' > gpg && chmod +x gpg && git config set gpg.program ./gpg

    $ git commit -S --allow-empty -m signed; git cat-file -p HEAD; git verify-commit HEAD; git verify-commit -v HEAD; git verify-commit --raw HEAD; git log --show-signature -1; git log --format='%G? %GS %GK %GF %GP %GT%n%GG' -1
    [main (root-commit) 4dd3e5c] signed
     Author: Ada <ada@example.com>
    tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904
    author Ada <ada@example.com> 1700000180 +0100
    committer Grace <grace@example.com> 1700000180 +0100
    gpgsig -----BEGIN PGP SIGNATURE-----
     
     for --status-fd=2 -b
     -----END PGP SIGNATURE-----

    signed
    tree 4b825dc642cb6eb9a060e54bf8d69288fbee4904
    author Ada <ada@example.com> 1700000180 +0100
    committer Grace <grace@example.com> 1700000180 +0100

    signed
    commit 4dd3e5c67013fcbe37a875b730f54b6fab592338
    gpg: fine
    Author: Ada <ada@example.com>
    Date:   Tue Nov 14 23:16:20 2023 +0100

        signed
    G Ada 0123456789ABCDEF 1111222233334444 5555666677778888 ultimate
    gpg: fine

    gpg: fine
    gpg: fine
    [GNUPG:] GOODSIG 0123456789ABCDEF Ada
    [GNUPG:] VALIDSIG 1111222233334444 2023-11-14 0 0 4 0 1 1 00 5555666677778888
    [GNUPG:] TRUST_ULTIMATE
    $ git tag -s -m "signed tag" v1; git cat-file -p v1; git tag -v v1; git verify-tag --format='%(refname:strip=2) %(signature:grade)' v1; git show v1 --format=%s; git commit -q --allow-empty -m unsigned; git verify-commit HEAD; git log --format='%s %G?'; git merge --verify-signatures HEAD~1; git switch -q -c other HEAD~1; git commit -q --allow-empty -m "not signed"; git switch -q main; git merge --verify-signatures other
    object 4dd3e5c67013fcbe37a875b730f54b6fab592338
    type commit
    tag v1
    tagger Grace <grace@example.com> 1700000600 +0100

    signed tag
    -----BEGIN PGP SIGNATURE-----

    for --status-fd=2 -b
    -----END PGP SIGNATURE-----
    object 4dd3e5c67013fcbe37a875b730f54b6fab592338
    type commit
    tag v1
    tagger Grace <grace@example.com> 1700000600 +0100

    signed tag
    tag v1
    Tagger: Grace <grace@example.com>

    signed tag
    -----BEGIN PGP SIGNATURE-----

    for --status-fd=2 -b
    -----END PGP SIGNATURE-----
    signed
    unsigned N
    signed G
    Already up to date.
    gpg: fine
    fatal: Commit 2909d4c does not have a GPG signature.
    [128]
    $ echo > bad; git verify-commit HEAD~1; git tag -v v1; git log --format='%G? %GS' HEAD~1 -1; rm bad; git -c gpg.program=false commit -S --allow-empty -m no; git -c gpg.program=./nothing commit -S --allow-empty -m no; git config set commit.gpgSign true; git commit -q --allow-empty -m "by default"; git commit -q --allow-empty --no-gpg-sign -m "not this one"; git log --format='%s %G?' -2; git rebase -q -f HEAD~2; git log --format='%s %G?' -2; git -c gpg.format=x commit --allow-empty -m no; git -c gpg.minTrustLevel=never verify-commit HEAD; git -c gpg.minTrustLevel=odd verify-commit HEAD
    object 4dd3e5c67013fcbe37a875b730f54b6fab592338
    type commit
    tag v1
    tagger Grace <grace@example.com> 1700000600 +0100

    signed tag
    B Ada
    not this one N
    by default G
    not this one G
    by default G
    error: gpg failed to sign the data:
    (no gpg output)
    fatal: failed to write commit object
    fatal: cannot exec './nothing': No such file or directory
    error: gpg failed to sign the data:
    (no gpg output)
    fatal: failed to write commit object
    error: invalid value for 'gpg.format': 'x'
    fatal: unable to parse 'gpg.format' from command-line config
    gpg: fine
    error: invalid value for 'gpg.mintrustlevel': 'odd'
    fatal: unable to parse 'gpg.mintrustlevel' from command-line config
    [128]
