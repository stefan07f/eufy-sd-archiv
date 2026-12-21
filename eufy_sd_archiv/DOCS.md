# Eufy SD Archive

Fetches the event clips from the SD card of standalone Eufy cameras (tested: Floodlight Cam E340 / T8425, no HomeBase, no cloud subscription) and saves them as MP4 with audio, sorted by day:

    /media/eufy/2026-10-12/FrontDoor_143025.mp4

The clips show up in the Home Assistant media browser under "Local media → eufy".

## Options

The option names are German; this is what they mean.

- **email / password**: Eufy account. Recommended: a second account that the cameras are shared with as a guest.
- **land**: country/region of the account (e.g. `DE`, `US`).
- **kameras** (cameras): camera names as shown in the Eufy app; empty = all.
- **start_datum** (start date): optional, `YYYY-MM-DD`. On the first start, everything from this day on is downloaded once (everything still on the SD card). After that only the regular sync runs. During this backfill, finished clips are uploaded every 5 minutes.
- **end_datum** (end date): optional, `YYYY-MM-DD`. Last day of the backfill; empty = until today. Example: `start_datum` 2026-10-01 and `end_datum` 2026-11-30 fetch only October and November. The regular sync of the last days keeps running regardless.
- **vorrang_von / vorrang_bis** (priority from / to): optional, `YYYY-MM-DD`. This range is fetched first during the backfill (e.g. the weeks that matter most), then the rest from `start_datum`. Empty `vorrang_bis` = until today.
- **tage_rueckwirkend** (days back): how many days are checked on every run. Clips that are already downloaded are skipped.
- **intervall_minuten** (interval in minutes): time between two regular runs (safety net).
- **bei_ereignis** (on event): `true` = a watcher stays connected to Eufy and, 90 s after every motion, person or doorbell event, downloads the new clips of the day.
- **ziel** (target): local folder (`/media/…` or `/share/…`). Clips always land here first.
- **speicher** (storage): `lokal` (local), `nextcloud` or `gdrive`. With Nextcloud or Google Drive the clips are uploaded after every run; a clip that was re-downloaded in full replaces the older copy.
- **lokal_behalten** (keep local copy): `true` = the local copy stays; `false` = deleted locally after upload. Downloaded clips are remembered in `/data/geladen.txt` and not downloaded again.

### Nextcloud
- **nextcloud_url**: e.g. `https://cloud.example.org`
- **nextcloud_benutzer** (user): user name
- **nextcloud_app_passwort** (app password): an app password (Nextcloud → Settings → Security → "Create new app password"), not the login password
- **nextcloud_ordner** (folder): target folder in Nextcloud, created if missing

### Google Drive
- **gdrive_token**: create once on a computer with rclone: `rclone authorize "drive" "drive.file"` → sign in in the browser → paste the whole JSON line `{"access_token":…}` it prints. With the `drive.file` scope the add-on only sees the files it uploaded itself.
- **gdrive_ordner** (folder): target folder in Google Drive

## First login

If Eufy asks for a verification code, the first login fails (see the log). Log in once on a computer with `node videos.mjs`, or wait for the code; the session is stored under `/data`.

Only one P2P session per camera works reliably. Don't run the command-line tool against the same camera while the add-on is downloading.

## How it works

- **List**: P2P `CMD_DATABASE_QUERY_LOCAL` (10017) with `start_time: "0"`, one day per query, paging via `end_id`.
- **Download**: `CMD_DOWNLOAD_VIDEO` (1024). The reply contains a 10-character code; the frames arrive on channel 100 + device channel and end with `CMD_DOWNLOAD_FINISH` (1304). The library's automatic download cancel (1051) after 5 s is suppressed, otherwise only about 10 s of each clip would arrive.
- **Decryption**: only the first 128 bytes of each keyframe, AES-128-ECB. The key is derived from the serial number, the P2P ID and the code, the same way as for the snapshots.
- **Completeness**: the number of frames received is compared with `frame_num` from the camera's database; a clip counts as complete at 98 %. Incomplete clips are fetched again (up to 3 attempts, and again on later runs); an existing file is only replaced by a better one.
- **Several cameras**: each standalone camera has its own P2P connection, so all cameras are downloaded at the same time.
- **Retries for old clips**: the backfill only counts as done when no clip failed or came back incomplete. Until then it is repeated every 6 hours, skipping everything already downloaded.
- **Status per day**: `<target>/<date>/_status.json` lists per camera how many clips the camera has that day (`erwartet`), how many are complete (`ok`), and which are `unvollstaendig`, missing (`fehlt`) or given up (`aufgegeben`, with reason), plus `in_arbeit` while that day is being processed. Failed or incomplete clips are retried right away, in up to 3 rounds per day (each with up to 3 attempts); what still fails is listed under `aufgegeben` so the day can be closed, and later runs keep trying. A day is done when `in_arbeit` is false and `ok` plus the number of `aufgegeben` equals `erwartet`.
- **Stuck camera**: a transfer that ends without the finish message is cancelled explicitly (command 1051). If the camera accepts downloads but sends nothing for 3 clips in a row, the add-on reboots it (at most 3 times per run), waits 2 minutes and carries on.
- **Local Advanced Encryption**: clips recorded while this setting (Eufy app → Video Encryption) was on (`encrypt_mode` 3) are protected with a key that only the account owner's app holds. They are skipped with a log line; switching the setting off only affects new clips. See [mega-yfue/eufy-sdk#385](https://github.com/mega-yfue/eufy-sdk/issues/385).

The full protocol description is in the [README](https://github.com/stefan07f/eufy-sd-archiv#how-the-download-and-decryption-work).
