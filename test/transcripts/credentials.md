# Passwords

<!-- only: disk -->

    $ git init -q && git config set credential.helper 'store --file=kept'; git credential fill <<
    > url=https://me@example.com/x
    fatal: could not read Password for 'https://me@example.com': terminal prompts disabled
    [128]
    $ git credential approve <<
    > protocol=https
    > host=example.com
    > username=me
    > password=secret
    $ cat kept; git credential fill <<
    > url=https://me@example.com/x
    https://me:secret@example.com
    protocol=https
    host=example.com
    username=me
    password=secret
    $ git credential reject <<
    > url=https://me@example.com/x
    $ cat kept; printf 'protocol=https\n' | git credential fill; printf 'url=https://%%zz/\n' | git credential fill; git credential nonsense; printf 'https://a:b%%20c@h.example\nhttp://d:e@h.example:81/p\n' > kept; printf 'protocol=https\nhost=h.example\n' | git credential fill; git config set credential.useHttpPath true; printf 'url=http://h.example:81/p\n' | git credential fill
    protocol=https
    host=h.example
    username=a
    password=b% c
    protocol=http
    host=h.example:81
    path=p
    username=d
    password=e
    fatal: refusing to work with credential missing host field
    fatal: could not read Username for 'https://%25%25zz': terminal prompts disabled
    usage: git credential (fill|approve|reject)
    $ printf '#!/bin/sh\necho "asked: $1" >&2\necho answer\n' > ask && chmod +x ask; git config unset credential.helper; printf 'url=https://q.example/r\n' | GIT_ASKPASS=./ask git credential fill; git config set credential.https://q.example.username someone; printf 'url=https://q.example/r\n' | GIT_ASKPASS=./ask git credential fill; git config set credential.helper '!f() { cat >&2; echo username=u; echo password=p; echo quit=1; }; f'; printf 'url=https://q.example/r\n' | git credential fill; printf 'capability[]=authtype\nurl=https://z.example\n' | git credential fill
    protocol=https
    host=q.example
    path=r
    username=answer
    password=answer
    protocol=https
    host=q.example
    path=r
    username=someone
    password=answer
    protocol=https
    host=q.example
    path=r
    username=u
    password=p
    protocol=https
    host=z.example
    username=u
    password=p
    asked: Username for 'https://q.example/r': 
    asked: Password for 'https://answer@q.example/r': 
    asked: Password for 'https://someone@q.example/r': 
    protocol=https
    host=q.example
    path=r
    username=someone
    protocol=https
    host=z.example
    $ printf 'protocol=https\nhost=h.example\nusername=u\npassword=p\n' | git credential-store --file=kept store; printf 'protocol=https\nhost=h.example\n' | git credential-store --file=kept get; printf 'protocol=https\nhost=h.example\nusername=u\n' | git credential-store --file=kept erase; cat kept; git credential-store
    username=u
    password=p
    https://a:b%%20c@h.example
    http://d:e@h.example:81/p
    usage: git credential-store [<options>] <action>

        --[no-]file <path>    fetch and store credentials in <path>
    [129]
