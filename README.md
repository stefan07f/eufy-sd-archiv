# Eufy SD Archive

Downloads event clips from the **SD card of standalone Eufy cameras** (no HomeBase, no cloud subscription) over P2P, decrypts them and saves them as MP4 with audio — locally, to Nextcloud or to Google Drive. Tested with the Floodlight Cam E340 (T8425).

**Typical questions this answers:** How do I download all videos from the SD card of my Eufy camera? How do I export or back up Eufy clips to my PC without HomeBase? How do I open or play `.zxvideo` files? Why can't I read the Eufy SD card on a computer (ext4, encrypted)? How do I decrypt Eufy recordings?

The Eufy app can play these clips, but there is no official way to export them in bulk, and the files on the card are encrypted. This project reproduces what the app does: it lists the recordings, requests each clip from the camera and decrypts it on the fly. See [How the download and decryption work](#how-the-download-and-decryption-work) below.

## Home Assistant add-on

Settings → Add-ons → Add-on Store → ⋮ → Repositories → add `https://github.com/stefan07f/eufy-sd-archiv`, then install **Eufy SD-Archiv**. Options and setup are described in [DOCS.md](eufy_sd_archiv/DOCS.md).

## Command line

Requires Node ≥ 22 and ffmpeg.

```bash
cd eufy_sd_archiv/app && npm ci
EUFY_USER=… EUFY_PASS=… node videos.mjs --von 2026-10-01 --bis 2026-10-31 --ziel ./clips
```

| Option | Meaning |
|---|---|
| `--von YYYY-MM-DD` / `--bis YYYY-MM-DD` | date range (from / to) |
| `--tage N` | instead of a range: the last N days |
| `--kamera NAME` | only this camera (name as shown in the Eufy app) |
| `--ziel FOLDER` | target folder, default `./clips` |

Environment variables: `EUFY_USER`, `EUFY_PASS`, `EUFY_COUNTRY` (default `DE`), `EUFY_SESSION_DIR` (where the login session is kept), `EUFY_INDEX` (optional file that remembers downloaded clips). On macOS the password can also come from the keychain (`EUFY_KEYCHAIN_SERVICE`, default `eufy-sd-archiv`).

Output: `<target>/<YYYY-MM-DD>/<Camera>_<HHMMSS>.mp4`.

## How the download and decryption work

Everything below was worked out on a T8425 in December 2026. Other standalone cameras with an SD card (device types that act as their own station) very likely behave the same way. The low-level P2P connection, login and key derivation come from [bropat/eufy-security-client](https://github.com/bropat/eufy-security-client); the encryption scheme was first described in [mega-yfue/eufy-sdk#385](https://github.com/mega-yfue/eufy-sdk/issues/385).

### 1. Connect

Log in to the Eufy cloud with the account that owns the camera (or a guest account it is shared with) and open a P2P session to the camera. A standalone camera is its own station: station serial = device serial. The cloud only supplies the credentials and the camera's `p2p_did`; **all video data comes straight from the camera**. The cloud event API returns nothing without a subscription.

### 2. List the recordings on the SD card

Send `CMD_SET_PAYLOAD` (1350) carrying `CMD_DATABASE` (1306) with the sub-command `CMD_DATABASE_QUERY_LOCAL` (10017):

```json
{ "account_id": "<admin_user_id>", "cmd": 1306, "mChannel": 0, "mValue3": 0,
  "payload": { "cmd": 10017, "table": "history_record_info", "transaction": "<timestamp>",
    "payload": { "count": 20, "detection_type": 0, "event_type": 0, "flag": 0,
                 "start_date": "20261012", "end_date": "20261012",
                 "start_time": "0", "storage_cloud": -1, "ai_type": 0 } } }
```

What we found:
- It only answers for **one day at a time** (`start_date` = `end_date`) and only with `start_time: "0"` for the first page.
- It returns the 20 newest records of that day. For the next page, send the same query with `start_time` set to the `end_id` from the previous answer; that returns older records. Stop when nothing new comes back.
- `CMD_DATABASE_QUERY_BY_DATE` (10006) never answered on the T8425. `CMD_DATABASE_COUNT_BY_DATE` (10008) works and tells you which days have recordings.

Each record contains, among other fields:

| Field | Example / meaning |
|---|---|
| `storage_path` | `/media/mmcblk0p1/Camera00/event/202610/20261012/20261012143025.zxvideo` |
| `thumb_path` | the matching `…_snapshot.jpg` |
| `start_time`, `end_time` | `2026-10-12 14:30:25` |
| `frame_num` | number of video frames — use it to check that a download is complete |
| `cipher_id`, `encrypt_mode` | `0` and `255` on the T8425; the RSA-based download path is **not** used |

### 3. Request a clip

Send `CMD_DOWNLOAD_VIDEO` (1024) as a string pair: `strValue` = `storage_path`, `strValueSub` = the account's `admin_user_id`, channel = the device channel (0 on a standalone camera).

- The camera acknowledges on command 1024 with 36 bytes: an int32 `0` followed by a **10-character ASCII code** (e.g. `0144285363`). This code is part of the decryption key and changes with every download.
- The clip is then streamed as P2P data type 3 (BINARY) on **channel 100 + device channel**, i.e. 101. `eufy-security-client` does not recognise this channel and drops the data, so the raw messages have to be captured yourself (here by hooking `parseDataMessage`).
- Command 1303 arrives early, and **1304 (`CMD_DOWNLOAD_FINISH`) marks the end** of the clip.

**Pitfall:** because the library never sees data on channel 101, its 5-second stream-data timer is never reset. After 5 s it calls `endStream()` and sends `CMD_DOWNLOAD_CANCEL` (1051) to the camera, which stops the transfer after roughly 10 seconds of video. Suppress `endStream` for the BINARY stream while your own download is running and wait for 1304 instead. Transfers run at about 1.5–2× real time.

### 4. Split the stream into frames

The captured bytes are a sequence of packets, each with a 16-byte header:

| Offset | Size | Content |
|---|---|---|
| 0 | 4 | magic `XZYH` |
| 4 | 2 | command (little-endian): `1300` video, `1301` audio |
| 6 | 4 | payload length (little-endian) |
| 12 | 1 | channel |

- **Video (1300)**: a 22-byte frame header, then the raw H.265/HEVC Annex-B data (H.264 on some models). In the frame header, bit 0 of byte 4 = keyframe, bytes 6–7 = picture number, bytes 14–17 = timestamp in ms (little-endian).
- **Audio (1301)**: a 16-byte header, then AAC with ADTS headers. Audio is not encrypted.

### 5. Decrypt

Only the **first 128 bytes of every keyframe** are encrypted; all other frames and the rest of each keyframe are plain. That is enough to make the files unplayable, because the parameter sets (VPS/SPS/PPS) and the start of the I-frame sit in those bytes.

- Algorithm: **AES-128-ECB**, no padding, over exactly those 128 bytes (8 blocks).
- Key: take `getImageKey(serialNumber, p2pDid, code)` from `eufy-security-client` (`build/http/utils.js`; the same function that decrypts the event snapshots), read the returned string as UTF-8 bytes and use the **first 16 bytes**.
  - `serialNumber`: the camera serial
  - `p2pDid`: the station's `p2p_did` from the cloud device list
  - `code`: the 10-character code from the 1024 acknowledgement of *this* download

```js
const key = Buffer.from(getImageKey(sn, p2pDid, code), "utf-8").subarray(0, 16);
const d = crypto.createDecipheriv("aes-128-ecb", key, null);
d.setAutoPadding(false);
Buffer.concat([d.update(frame.subarray(0, 128)), d.final()]).copy(frame, 0);
```

After decryption the keyframe starts with `00 00 00 01 40 01` (HEVC VPS).

### 6. Build the MP4

Write all video frames — starting at the first keyframe that carries parameter sets — to a raw `.hevc` file and the audio payloads to an `.aac` file, compute the frame rate from the timestamps (about 15 fps) and mux without re-encoding:

```bash
ffmpeg -f hevc -framerate 15 -i v.hevc -i a.aac -c copy -tag:v hvc1 -movflags +faststart out.mp4
```

Compare the number of video frames with `frame_num` from the record; if fewer than about 60 % arrived, request the clip again.

### Snapshots

`thumb_path` can be fetched with the library's `station.downloadImage()`. Snapshots carry a header `eufysecurity:<SN>:<code>:` and are decrypted by the library itself.

## Compatibility

| Camera | Status |
|---|---|
| Floodlight Cam E340 (T8425) | tested |
| other standalone Eufy cameras with SD card (e.g. SoloCam, Indoor Cam, Floodlight, Video Doorbell without HomeBase) | untested – likely similar, feedback welcome |
| cameras behind a HomeBase | untested – the station is the HomeBase, channel and paths differ |

If you try another model, please open an issue with the model number and the add-on log.

## Notes

Only meant for your own cameras and your own account. Recordings may include people and, depending on the camera settings, audio — check the privacy and recording laws that apply to you before using or sharing footage.
