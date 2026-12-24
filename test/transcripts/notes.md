# Notes and replacements

    $ git init -q -b main && git commit -q --allow-empty -m one && git commit -q --allow-empty -m two && git commit -q --allow-empty -m three

## Notes

    $ git notes; git notes add -m "a note"; git notes add -m again; git notes add -f -m "another" -m "paragraph" HEAD~1; git notes; git notes list HEAD; git notes show HEAD~1; git notes show HEAD~2; git log --format='%s%n%N' --notes
    a941c2e33656b2444712059e9c8c4dbbf3acd958 c7ba0ebd2d74318d61014f5accba749f9f7129aa
    009c448dd0387779250f1f0eb75c6948a582ffc7 df18788115ae703c791bba806581b802b99709b2
    a941c2e33656b2444712059e9c8c4dbbf3acd958
    another

    paragraph
    three
    a note

    two
    another

    paragraph

    one

    error: Cannot add notes. Found existing notes for object c7ba0ebd2d74318d61014f5accba749f9f7129aa. Use '-f' to overwrite existing notes
    error: no note found for object 210698b97c3550b444ef2165f7752604ef7bdb03.
    $ git notes append -m "more" HEAD; git notes append --separator=-- -m "and more" HEAD; git notes show; git notes copy HEAD HEAD~2; git notes copy HEAD HEAD~2; git notes copy -f HEAD~1 HEAD~2; git notes remove HEAD~1; git notes remove HEAD~1; git notes remove --ignore-missing HEAD~1; git notes get-ref
    a note

    more
    --
    and more
    refs/notes/commits
    error: Cannot copy notes. Found existing notes for object 210698b97c3550b444ef2165f7752604ef7bdb03. Use '-f' to overwrite existing notes
    Overwriting existing notes for object 210698b97c3550b444ef2165f7752604ef7bdb03
    Removing note for object HEAD~1
    Object HEAD~1 has no note
    Object HEAD~1 has no note
    $ git notes --ref=other add -m "in another place" HEAD; git log -1 --notes=other --notes=commits; git log -1 --no-notes --format=%N; git config set notes.displayRef 'refs/notes/*'; git log -1; git ls-tree refs/notes/commits | wc; git log --oneline refs/notes/commits
    commit c7ba0ebd2d74318d61014f5accba749f9f7129aa
    Author: Ada <ada@example.com>
    Date:   Tue Nov 14 23:17:20 2023 +0100

        three

    Notes (other):
        in another place

    Notes:
        a note
        
        more
        --
        and more
    %N
    commit c7ba0ebd2d74318d61014f5accba749f9f7129aa
    Author: Ada <ada@example.com>
    Date:   Tue Nov 14 23:17:20 2023 +0100

        three

    Notes:
        a note
        
        more
        --
        and more

    Notes (other):
        in another place
    2
    2a78458 Notes removed by 'git notes remove'
    2e2db7a Notes added by 'git notes copy'
    5387874 Notes added by 'git notes copy'
    e0c1ee0 Notes added by 'git notes append'
    b56ea91 Notes added by 'git notes append'
    068db97 Notes added by 'git notes add'
    37926e5 Notes added by 'git notes add'
    $ git notes merge other; git notes show; git notes merge --abort; git notes --ref=x merge -s union other; git notes merge -s cat_sort_uniq other; git notes merge nothing; git notes prune -n; git notes nonsense; echo from a file > f && git notes add -f -F f HEAD~1 && git notes show HEAD~1; git notes add -f -C $(git notes list HEAD~1) HEAD~2; git notes show HEAD~2
    Auto-merging notes for c7ba0ebd2d74318d61014f5accba749f9f7129aa
    CONFLICT (add/add): Merge conflict in notes for object c7ba0ebd2d74318d61014f5accba749f9f7129aa
    a note

    more
    --
    and more
    Concatenating unique lines in local and remote notes for c7ba0ebd2d74318d61014f5accba749f9f7129aa
    from a file
    from a file
    Automatic notes merge failed. Fix conflicts in .git/NOTES_MERGE_WORKTREE and commit the result with 'git notes merge --commit', or abort the merge with 'git notes merge --abort'.
    error: unknown subcommand: `nonsense'
    usage: git notes [--ref <notes-ref>] [list [<object>]]
       or: git notes [--ref <notes-ref>] add [-f] [--allow-empty] [--[no-]separator|--separator=<paragraph-break>] [--[no-]stripspace] [-m <msg> | -F <file> | (-c | -C) <object>] [<object>] [-e]
       or: git notes [--ref <notes-ref>] copy [-f] <from-object> <to-object>
       or: git notes [--ref <notes-ref>] append [--allow-empty] [--[no-]separator|--separator=<paragraph-break>] [--[no-]stripspace] [-m <msg> | -F <file> | (-c | -C) <object>] [<object>] [-e]
       or: git notes [--ref <notes-ref>] edit [--allow-empty] [<object>]
       or: git notes [--ref <notes-ref>] show [<object>]
       or: git notes [--ref <notes-ref>] merge [-v | -q] [-s <strategy>] <notes-ref>
       or: git notes merge --commit [-v | -q]
       or: git notes merge --abort [-v | -q]
       or: git notes [--ref <notes-ref>] remove [<object>...]
       or: git notes [--ref <notes-ref>] prune [-n] [-v]
       or: git notes [--ref <notes-ref>] get-ref

        --[no-]ref <notes-ref>
                              use notes from <notes-ref>

    Overwriting existing notes for object 210698b97c3550b444ef2165f7752604ef7bdb03

## Replacements

    $ X=$(git commit-tree -m "in its place" HEAD^{tree}) && git replace HEAD~1 $X && git log --oneline; git --no-replace-objects log --oneline; git replace; git replace -l --format=medium; git replace --format=long; git replace HEAD~1 $X; git replace -d HEAD~1; git replace -d HEAD~1; git replace -d $(git rev-parse HEAD~1); git log --oneline
    c7ba0eb three
    df18788 in its place
    c7ba0eb three
    df18788 two
    210698b one
    df18788115ae703c791bba806581b802b99709b2
    df18788115ae703c791bba806581b802b99709b2 -> 72048e5dcebe98114e39b4320f29c482dca7c47f
    df18788115ae703c791bba806581b802b99709b2 (commit) -> 72048e5dcebe98114e39b4320f29c482dca7c47f (commit)
    Deleted replace ref 'df18788115ae703c791bba806581b802b99709b2'
    c7ba0eb three
    df18788 two
    210698b one
    error: replace ref 'refs/replace/df18788115ae703c791bba806581b802b99709b2' already exists
    error: replace ref 'df18788115ae703c791bba806581b802b99709b2' not found
    error: replace ref 'df18788115ae703c791bba806581b802b99709b2' not found
    $ git replace --graft HEAD; git log --oneline; git log -1 --format=%d; git replace --graft HEAD HEAD~9; git replace --convert-graft-file; git replace -f --graft HEAD $X; git log --oneline; git replace HEAD HEAD^{tree}; git replace HEAD HEAD; git fsck
    c7ba0eb three
     (HEAD -> main, replaced)
    c7ba0eb three
    72048e5 in its place
    dangling commit b0bbda7e8d89c55835999fed0581a0fa193f126d
    dangling commit 641e41aeb1e625144a49f2406247f61ee6f5b8bf
    error: not a valid object name: 'HEAD~9'
    error: Objects must be of the same type.
    'HEAD' points to a replaced object of type 'commit'
    while 'HEAD^{tree}' points to a replacement object of type 'tree'.
    error: replace ref 'refs/replace/c7ba0ebd2d74318d61014f5accba749f9f7129aa' already exists
