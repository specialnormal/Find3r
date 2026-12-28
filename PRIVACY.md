# Privacy

Your files never pass through the developer of Find3r. The app, or the server you run yourself, talks directly to the
storage you add. There is no account.

Two things may leave your computer besides that. Both can be turned off in Settings. This page is true for Find3r and for
Find3r Edge.

## Error reports, usage counts, timings and transfer totals

They are **on until you turn them off**, and tell the developer what breaks, how much Find3r is used and what is slow. Find3r says so
when it first starts. It notes nothing before that notice was on the screen, and sends nothing before you press OK or an
hour has passed since. If you agreed before timings or transfer totals were added, it shows the notice again and
takes none of them until then.

When you close the app, its helper stays for up to three seconds to send what is left. What could not be sent, because
that was too short or you were offline, waits in `report.json` in Find3r's own folder for five
days at most. It holds nothing but what this page lists. An error may be sent again when nobody confirmed it.

| | What is sent |
|---|---|
| When Find3r fails | The kind of error, such as `TypeError`, and the places in Find3r's own code. Never its message. Five a day at most |
| Usage | How often Find3r started, days on which it ran, finished jobs by kind and result, new connections by provider and result, and failed requests by reason |
| Timings | How long Find3r took to start, a folder took to open (by provider, from the cache or not, and result) and a job took (by kind and result), in rounded milliseconds |
| Transfer totals | How many files arrived whole by upload and by download, their bytes together, and how many requests were sent to storage to list something or to read what is known about an object or a bucket. Once an hour and when Find3r closes. Bytes are rounded to two digits and to 1,000 at least, and are only sent for ten transfers or more |
| With all | The version of Find3r, whether it is the web app, a desktop app or Find3r Edge, the system and the processor |

**Never sent:** names of files, folders or buckets, what a single file is or how large it is, addresses of servers, keys, passwords, the text of an error, and any
number that stands for you or your computer. So a report cannot be traced back to a person, and for the same reason one
that was sent cannot be found again and deleted for you.

They go to [Sentry](https://sentry.io), which works for the developer and receives them at an address in its EU region.
Like every service on the internet it sees the IP address a request comes from. Find3r asks it not to store that address.

**To turn them off:** press **Turn Off** in the notice, or clear **Send error reports, usage counts, timings and transfer totals** in
Settings. What was not sent yet is thrown away. Whoever runs a server can turn them off for everybody with `FIND3R_REPORT=false`.
Apps, servers and Docker images you build yourself never report anything.

## Looking for new versions

Daily checks and background downloads are **off until you allow each one**. You can also ask once with **Check Now**
or download one offered update. Turning off daily checks stops background downloads. Restarting requires your approval.

The desktop app asks `raw.githubusercontent.com` for the signed release list for Find3r or Find3r Edge.
A download goes to `github.com` and its file host, `release-assets.githubusercontent.com`. GitHub can see your IP
address, which release channel you check and the version and operating system of the package you request. The
updater sends no account, file listing, storage address or device identifier.

For the web app the server checks `github.com` and GitHub sees the server's IP address. The tab learns about
a changed build from your own server. Opening release notes or **Get Help** in your browser takes you to GitHub.

## On your computer

Remotes, keys and a cache of folders and previews stay in Find3r's own folder. The README tells
[where that is](README.md#where-your-data-is) and how it is protected.

## Questions

[Help with Find3r](SUPPORT.md#contact) says how to reach us. Issues are public, so it also says what to leave out.
