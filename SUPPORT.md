# Help with Find3r

Most problems at the start have one of the causes below. If yours is not here, [report it](#contact).

## Find3r does not start

| What you see | What to do |
|---|---|
| Find3r is already open | Use the other window. If there is none, restart your computer and open Find3r again. |
| The key to your saved remotes is missing or does not fit | Put the whole [data folder](README.md#where-your-data-is) back from a backup. Without one, quit Find3r, rename that folder and add your remotes again. Your files in the cloud are not affected. |
| A newer version of Find3r has used this data | Install the [newest version](https://github.com/specialnormal/Find3r/releases/latest). |
| Find3r is not complete | Unpack the download again. On a Mac, move Find3r to Applications. On Windows, choose **Extract All** and open `Find3r.exe` in the new folder. |
| The Find3r service stopped | Press **Restart**, or **Try Again**. Jobs that were running can be resumed. |

**Windows says "Windows protected your PC".** The Windows app is not signed yet.
[Compare its sum](README.md#download) first, then choose **More info** and **Run anyway**. If Smart App Control blocks
it, there is no exception for one app. Leave Smart App Control on and use the web app instead.

**An update does not install on a Mac.** Find3r 0.9.0 and 0.9.1 have to be
[replaced by hand once](README.md#download).

## A remote does not connect

- Check the endpoint, the region and both keys. The form says where your provider shows them.
- The key needs permission to list buckets or, with a bucket in the address, to list that bucket.
- For a server in your own network, allow Find3r under **System Settings → Privacy & Security → Local Network** on a Mac.

## Before you report a bug

Have this ready:

1. What you did, what you expected and what happened instead, with the words on the screen.
2. The version of Find3r. Settings show it. If they do not open, choose **Get Info** on the app in Finder, or
   **Properties → Details** on `Find3r.exe`.
3. Your system and its version, and the provider, such as Cloudflare R2.

**Never send** an access key, a secret key, a password or the data folder: `master.key` in it opens your saved keys.
Cover names of files and buckets in pictures if they are private.

## Contact

Find3r is free and comes without personal support. [Open an issue](https://github.com/specialnormal/Find3r/issues) for a bug.
Issues are read when there is time, and an answer is not promised. If you can fix it yourself, a
[pull request](https://github.com/specialnormal/Find3r/pulls) is welcome.

**Issues are public.** Leave out keys, names of files and buckets, and anything else that is private.
