# Attributes, line ends and archives

    $ git init -q -b main && printf '*.txt text\n*.crlf text eol=crlf\n*.bin -text\n*.id ident\nold export-ignore\nver export-subst\n' > .gitattributes && git add . && git commit -qm attributes

## Line ends

    $ printf 'a\r\nb\r\n' > x.txt && printf 'a\nb\n' > y.crlf && printf 'a\r\nb\n' > z.bin && printf 'c\r\n' > auto && git add .; git ls-files --eol; git diff --cached; git commit -qm files; rm x.txt y.crlf; git checkout x.txt y.crlf; cat x.txt y.crlf; git status -s
    i/lf    w/lf    attr/                 	.gitattributes
    i/crlf  w/crlf  attr/                 	auto
    i/lf    w/crlf  attr/text             	x.txt
    i/lf    w/lf    attr/text eol=crlf    	y.crlf
    i/mixed w/mixed attr/-text            	z.bin
    diff --git a/auto b/auto
    new file mode 100644
    index 0000000..764d69f
    --- /dev/null
    +++ b/auto
    @@ -0,0 +1 @@
    +c\r
    diff --git a/x.txt b/x.txt
    new file mode 100644
    index 0000000..422c2b7
    --- /dev/null
    +++ b/x.txt
    @@ -0,0 +1,2 @@
    +a
    +b
    diff --git a/y.crlf b/y.crlf
    new file mode 100644
    index 0000000..422c2b7
    --- /dev/null
    +++ b/y.crlf
    @@ -0,0 +1,2 @@
    +a
    +b
    diff --git a/z.bin b/z.bin
    new file mode 100644
    index 0000000..4565b4d
    --- /dev/null
    +++ b/z.bin
    @@ -0,0 +1,2 @@
    +a\r
    +b
    a
    b
    a\r
    b\r
    warning: in the working copy of 'x.txt', CRLF will be replaced by LF the next time Git touches it
    warning: in the working copy of 'y.crlf', LF will be replaced by CRLF the next time Git touches it
    Updated 2 paths from the index
    $ git config set core.autocrlf true; rm auto; git checkout auto; printf 'n\n' > new && git add new; git config set core.autocrlf input; printf 'm\r\n' > new && git add new; git ls-files --eol new; git config set core.safecrlf true; printf 'o\r\n' > o; git add o; git config unset core.safecrlf; git config unset core.autocrlf; printf 'x* text=auto\n' >> .gitattributes; printf 'm\r\n' > new; git status -s; git add --renormalize .; git status -s
    i/lf    w/crlf  attr/                 	new
     M .gitattributes
    AM new
    ?? o
    M  .gitattributes
    A  new
    ?? o
    Updated 1 path from the index
    warning: in the working copy of 'new', LF will be replaced by CRLF the next time Git touches it
    warning: in the working copy of 'new', CRLF will be replaced by LF the next time Git touches it
    fatal: CRLF would be replaced by LF in o

## Keywords and encodings

    $ printf 'v $Id$ x\n' > v.id && git add v.id && cat v.id; rm v.id; git checkout v.id; cat v.id; git diff; printf 'v $Id: old $ y\n' > v.id; git diff v.id; printf '*.u16 working-tree-encoding=UTF-16LE\n*.l1 working-tree-encoding=ISO-8859-1\n' >> .gitattributes; printf 'h\0i\0\n\0' > w.u16; git add w.u16; git cat-file -p :w.u16; printf '\351\n' > e.l1 && git add e.l1; git cat-file -p :e.l1; rm e.l1; git checkout e.l1; cat e.l1 | wc
    v $Id$ x
    v $Id: 035812a1a8338b4bcbb02679c3eab2909a63abe1 $ x
    diff --git a/v.id b/v.id
    index 035812a..21437b3 100644
    --- a/v.id
    +++ b/v.id
    @@ -1 +1 @@
    -v $Id$ x
    +v $Id$ y
    hi
    é
    1
    Updated 1 path from the index
    Updated 1 path from the index
    $ printf 'x' > odd.u16; git add odd.u16; rm odd.u16; git commit -qm more; git -c i18n.logOutputEncoding=ISO-8859-1 log -1 --format=%s; git -c i18n.commitEncoding=ISO-8859-1 commit -q --allow-empty -m "plain"; git cat-file -p HEAD; git log -1 --encoding=UTF-8 --format=%s%e
    more
    tree c7b1ba0583080f50ccf82a8d55b6c2013eb47dae
    parent a8e8fb0a71d34d31b5949b4f904972e153adbc6f
    author Ada <ada@example.com> 1700002100 +0100
    committer Grace <grace@example.com> 1700002100 +0100
    encoding ISO-8859-1

    plain
    plainISO-8859-1
    fatal: failed to encode 'odd.u16' from UTF-16LE to UTF-8

## Archives

    $ mkdir d && echo 1 > d/f && echo 2 > old && printf '$Format:%%h %%s$\n' > ver && ln -s d/f link && chmod +x d/f && git add . && git commit -qm "for the archive"; git archive HEAD | wc; git archive --format=zip HEAD > a.zip; git archive --list; git archive --prefix=p/ HEAD d > a.tar; git archive -o b.tar.gz HEAD; git archive nothing; git archive HEAD nothing; git archive --format=x HEAD
    24
    tar
    tgz
    tar.gz
    zip
    fatal: not a valid object name: nothing
    fatal: pathspec 'nothing' did not match any files
    fatal: Unknown archive format 'x'
    [128]
    $ git archive HEAD | git get-tar-commit-id; git archive --prefix=q/ --add-file=new --add-virtual-file=v:content -v HEAD d > c.tar; git -c tar.umask=022 archive HEAD^{tree} | wc; git archive --remote=. HEAD d | wc
    ba68aae36abb756721abfca6525f78a39a8a89f7
    23
    2
    q/
    q/d/
    q/d/f
