# Maintenance on a schedule

<!-- only: disk -->

The programs of the machine are played by test/programs/table and test/programs/logger.

    $ git init -q r; cd r; GIT_TEST_MAINT_SCHEDULER='crontab:table table' git maintenance start --scheduler=crontab; cat $HOME/table; git config get maintenance.auto; git config get maintenance.strategy; git config list --global; GIT_TEST_MAINT_SCHEDULER='crontab:table table' git maintenance stop; cat $HOME/table; git maintenance unregister; git maintenance unregister; git maintenance unregister --force; git config list --global; cd ..
    # BEGIN GIT MAINTENANCE SCHEDULE
    # The following schedule was created by Git
    # Any edits made in this region might be
    # replaced in the future by a Git command.

    13 1-23 * * * "/libexec/git" --exec-path="/libexec" -c credential.interactive=false -c core.askPass=true  for-each-repo --keep-going --config=maintenance.repo maintenance run --schedule=hourly
    13 0 * * 1-6 "/libexec/git" --exec-path="/libexec" -c credential.interactive=false -c core.askPass=true  for-each-repo --keep-going --config=maintenance.repo maintenance run --schedule=daily
    13 0 * * 0 "/libexec/git" --exec-path="/libexec" -c credential.interactive=false -c core.askPass=true  for-each-repo --keep-going --config=maintenance.repo maintenance run --schedule=weekly

    # END GIT MAINTENANCE SCHEDULE
    false
    incremental
    maintenance.repo=/w/r
    fatal: repository '/w/r' is not registered

    $ cd r; GIT_TEST_MAINT_SCHEDULER='launchctl:logger' git maintenance start --scheduler=launchctl; cat $HOME/log; ls $HOME/Library/LaunchAgents; cat $HOME/Library/LaunchAgents/org.git-scm.git.hourly.plist; GIT_TEST_MAINT_SCHEDULER='launchctl:logger' git maintenance stop; rm $HOME/log; cd ..
    bootout gui/UID /w/Library/LaunchAgents/org.git-scm.git.hourly.plist
    bootstrap gui/UID /w/Library/LaunchAgents/org.git-scm.git.hourly.plist
    bootout gui/UID /w/Library/LaunchAgents/org.git-scm.git.daily.plist
    bootstrap gui/UID /w/Library/LaunchAgents/org.git-scm.git.daily.plist
    bootout gui/UID /w/Library/LaunchAgents/org.git-scm.git.weekly.plist
    bootstrap gui/UID /w/Library/LaunchAgents/org.git-scm.git.weekly.plist
    org.git-scm.git.daily.plist
    org.git-scm.git.hourly.plist
    org.git-scm.git.weekly.plist
    <?xml version="1.0"?>
    <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
    <plist version="1.0"><dict>
    <key>Label</key><string>org.git-scm.git.hourly</string>
    <key>ProgramArguments</key>
    <array>
    <string>/libexec/git</string>
    <string>--exec-path=/libexec</string>
    <string>-c</string>
    <string>credential.interactive=false</string>
    <string>-c</string>
    <string>core.askPass=true</string>
    <string>for-each-repo</string>
    <string>--keep-going</string>
    <string>--config=maintenance.repo</string>
    <string>maintenance</string>
    <string>run</string>
    <string>--schedule=hourly</string>
    </array>
    <key>StartCalendarInterval</key>
    <array>
    <dict>
    <key>Hour</key><integer>1</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>2</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>3</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>4</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>5</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>6</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>7</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>8</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>9</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>10</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>11</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>12</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>13</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>14</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>15</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>16</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>17</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>18</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>19</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>20</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>21</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>22</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    <dict>
    <key>Hour</key><integer>23</integer>
    <key>Minute</key><integer>13</integer>
    </dict>
    </array>
    </dict>
    </plist>

    $ cd r; GIT_TEST_MAINT_SCHEDULER='systemctl:logger' git maintenance start --scheduler=systemd-timer; cat $HOME/log; ls $HOME/.config/systemd/user; cat $HOME/.config/systemd/user/git-maintenance@hourly.timer; cat $HOME/.config/systemd/user/git-maintenance@.service; GIT_TEST_MAINT_SCHEDULER='systemctl:logger' git maintenance stop; ls $HOME/.config/systemd/user; rm $HOME/log; cd ..
    --user enable --now git-maintenance@hourly.timer
    --user enable --now git-maintenance@daily.timer
    --user enable --now git-maintenance@weekly.timer
    git-maintenance@.service
    git-maintenance@daily.timer
    git-maintenance@hourly.timer
    git-maintenance@weekly.timer
    # This file was created and is maintained by Git.
    # Any edits made in this file might be replaced in the future
    # by a Git command.

    [Unit]
    Description=Optimize Git repositories data

    [Timer]
    OnCalendar=*-*-* 1..23:13:00
    Persistent=true

    [Install]
    WantedBy=timers.target
    # This file was created and is maintained by Git.
    # Any edits made in this file might be replaced in the future
    # by a Git command.

    [Unit]
    Description=Optimize Git repositories data

    [Service]
    Type=oneshot
    ExecStart="/libexec/git" --exec-path="/libexec" -c credential.interactive=false -c core.askPass=true  for-each-repo --keep-going --config=maintenance.repo maintenance run --schedule=%i
    LockPersonality=yes
    MemoryDenyWriteExecute=yes
    NoNewPrivileges=yes
    RestrictAddressFamilies=AF_UNIX AF_INET AF_INET6 AF_VSOCK
    RestrictNamespaces=yes
    RestrictRealtime=yes
    RestrictSUIDSGID=yes
    SystemCallArchitectures=native
    SystemCallFilter=@system-service

    $ cd r; GIT_TEST_MAINT_SCHEDULER='schtasks:logger' git maintenance start --scheduler=schtasks; cat $HOME/log; GIT_TEST_MAINT_SCHEDULER='schtasks:logger' git maintenance stop; rm $HOME/log; GIT_TEST_MAINT_SCHEDULER='crontab:false,systemctl:true' git maintenance start --scheduler=crontab; git maintenance start --scheduler=nonsense; git maintenance start extra; cd ..
    /create /tn Git Maintenance (hourly) /f /xml /w/r/.git/schedule_hourly_XXXXXX
    /create /tn Git Maintenance (daily) /f /xml /w/r/.git/schedule_daily_XXXXXX
    /create /tn Git Maintenance (weekly) /f /xml /w/r/.git/schedule_weekly_XXXXXX
    error: 'crontab' died
    fatal: failed to set up maintenance schedule
    error: unrecognized --scheduler argument 'nonsense'
    usage: git maintenance start [--scheduler=<scheduler>]

        --scheduler <scheduler>
                              scheduler to trigger git maintenance run

    $ cd r; echo 1 > a; git add a; git commit -qm one; git config set maintenance.gc.enabled false; git config set maintenance.commit-graph.schedule hourly; git config set maintenance.loose-objects.enabled true; GIT_TRACE2_EVENT= git maintenance run --schedule=hourly; ls .git/objects/info; git maintenance run --task=loose-objects --task=incremental-repack --task=pack-refs --task=reflog-expire --task=worktree-prune --task=rerere-gc; git count-objects; git maintenance run --task=nonsense; git maintenance run --task=gc --task=gc; git maintenance run --schedule=weekly --auto; git maintenance is-needed; git maintenance is-needed --auto --task=gc; git maintenance run --detach --task=commit-graph; cd ..
    commit-graphs
    3 objects, 12 kilobytes
    error: 'nonsense' is not a valid task
    error: task 'gc' cannot be selected multiple times
    fatal: options '--auto' and '--schedule=' cannot be used together
