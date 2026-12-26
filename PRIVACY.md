# Privacy

Your files never pass through the developer of Find3r. The app, or the server you run yourself, talks directly to the
storage you add. There is no account.

**Find3r Edge never sends error reports or usage counts and never checks for updates.**

In the stable release, two things may leave your computer besides that. Both can be turned off in Settings.

## Error reports and usage counts

They are **on until you turn them off**, and tell the developer what breaks and how much Find3r is used. Find3r says so
when it first starts. It notes nothing before that notice was on the screen, and sends nothing before you press OK or an
hour has passed since.

| | What is sent |
|---|---|
| When Find3r fails | The kind of error, such as `TypeError`, and the places in Find3r's own code. Never its message. Five a day at most |
| Usage | How often Find3r started, days on which it ran, finished jobs by kind and result, new connections by provider and result, and failed requests by reason |
| With both | The version of Find3r, web or desktop, the system and the processor |

**Never sent:** names of files, folders or buckets, addresses of servers, keys, passwords, the text of an error, and any
number that stands for you or your computer. So a report cannot be traced back to a person, and for the same reason one
that was sent cannot be found again and deleted for you.

They go to [Sentry](https://sentry.io), which works for the developer and receives them at an address in its EU region.
Like every service on the internet it sees the IP address a request comes from. Find3r asks it not to store that address.

**To turn them off:** press **Turn Off** in the notice, or clear **Send error reports and usage counts** in Settings.
What was not sent yet is thrown away. Whoever runs a server can turn them off for everybody with `FIND3R_REPORT=false`.
Apps, servers and Docker images you build yourself never report anything.

## Looking for new versions

This is **off until you allow it**. Once a day Find3r then asks github.com for the number of the latest version. GitHub
sees the IP address and nothing about you or your files.

## On your computer

Remotes, keys and a cache of folders and previews stay in Find3r's own folder. The README tells
[where that is](README.md#where-your-data-is) and how it is protected.

## Questions

Open an [issue](https://github.com/specialnormal/Find3r/issues). It is public, so leave out names of files, keys and
anything else that is private.
