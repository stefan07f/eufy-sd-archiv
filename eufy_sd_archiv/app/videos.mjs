#!/usr/bin/env node
// Lädt die SD-Karten-Clips eigenständiger Eufy-Kameras (getestet: T8425) per P2P herunter,
// entschlüsselt sie und legt sie als MP4 (Video + Ton) ab.
//
//   node videos.mjs --von 2026-10-07 --bis 2026-10-27 [--kamera "Haustür"] [--ziel ORDNER]
//
// Ablauf je Clip (herausgefunden 2026-12-11, siehe mega-yfue/eufy-sdk#385):
//  - Liste: CMD_DATABASE_QUERY_LOCAL (10017) mit start_time "0", pro Tag, Blättern über end_id.
//  - Download: CMD_DOWNLOAD_VIDEO (1024) als String-Paar. Antwort enthält einen 10-stelligen Code.
//    Die Frames (1300 Video, 1301 Audio) kommen auf Kanal 100+Kanal; die Bibliothek verwirft sie,
//    deshalb fangen wir die Rohdaten selbst ab.
//  - Entschlüsseln: nur die ersten 128 Byte jedes Keyframes, AES-128-ECB,
//    Schlüssel = erste 16 Byte von getImageKey(seriennummer, p2p_did, code).

import { writeFileSync, mkdirSync, existsSync, renameSync, rmSync, readFileSync, appendFileSync, copyFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createDecipheriv } from "node:crypto";
import { createRequire } from "node:module";
import { join } from "node:path";
import { homedir } from "node:os";
import { anmelden, verbindeStation, HIER } from "./zugang.mjs";

const { getImageKey } = createRequire(import.meta.url)("./node_modules/eufy-security-client/build/http/utils.js");

const args = process.argv.slice(2);
const arg = (n, d) => { const i = args.indexOf(n); return i >= 0 && args[i + 1] ? args[i + 1] : d; };
const TAGE = arg("--tage");
const heute = new Date();
const isoTag = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const VON = arg("--von", TAGE ? isoTag(new Date(heute.getTime() - Number(TAGE) * 864e5)) : undefined);
const BIS = arg("--bis", TAGE ? isoTag(heute) : undefined);
const KAMERA = arg("--kamera");
const ZIEL = arg("--ziel", join(process.cwd(), "clips"));
if (!VON || !BIS) { console.error("Aufruf: node videos.mjs (--von JJJJ-MM-TT --bis JJJJ-MM-TT | --tage N) [--kamera NAME] [--ziel ORDNER]"); process.exit(1); }
const warte = (s) => new Promise((r) => setTimeout(r, s * 1000));

// --- Debug-Log: Antworten auf 10017 (Liste) abgreifen
let listAntwort = null;
const log = {
  trace() {}, info() {}, warn() {}, error() {},
  debug: (...a) => { for (const x of a) if (x && typeof x.payload === "string" && x.payload.includes('"cmd":10017')) { try { listAntwort = { station: x.stationSN, ...JSON.parse(x.payload) }; } catch {} } },
};
const { eufy } = await anmelden({ logging: { level: 4, categories: [{ category: "p2p", level: 1 }] }, log });

function listeAbfrage(st, tag, startTime) {
  return new Promise((resolve) => {
    listAntwort = null;
    st.p2pSession.sendCommandWithStringPayload({
      commandType: 1350,
      value: JSON.stringify({ account_id: st.rawStation.member.admin_user_id, cmd: 1306, mChannel: 0, mValue3: 0,
        payload: { cmd: 10017, table: "history_record_info", transaction: `${Date.now()}`,
          payload: { count: 20, detection_type: 0, event_type: 0, flag: 0, start_date: tag, end_date: tag, start_time: startTime, storage_cloud: -1, ai_type: 0 } } }),
      channel: 0,
    }, { command: { name: "stationDatabaseQueryLocal" } });
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (listAntwort && listAntwort.station === st.getSerial()) { clearInterval(iv); resolve(listAntwort); }
      else if (Date.now() - t0 > 20000) { clearInterval(iv); resolve(null); }
    }, 200);
  });
}
async function clipsEinesTages(st, tag) {
  const alle = new Map();
  let cursor = "0";
  for (let s = 0; s < 200; s++) {
    let a = await listeAbfrage(st, tag, cursor);
    if (!a) { await warte(2); a = await listeAbfrage(st, tag, cursor); }
    if (!a) break;
    const recs = Array.isArray(a.data) ? a.data.flatMap((d) => d.payload || []).filter((r) => r.storage_path) : [];
    let neu = 0;
    for (const r of recs) if (!alle.has(r.record_id)) { alle.set(r.record_id, r); neu++; }
    if (!recs.length || !neu || !a.end_id) break;
    cursor = String(a.end_id);
  }
  return [...alle.values()].sort((a, b) => (a.start_time < b.start_time ? -1 : 1));
}

// --- Download-Mitschnitt je Station
const mitschnitt = new Map(); // stationSN -> { teile: [], code, letzte, fertig }
function haken(st) {
  const sess = st.p2pSession;
  if (sess.__sdArchivHaken) return;
  sess.__sdArchivHaken = true;
  const sn = st.getSerial();
  const origParse = sess.parseDataMessage.bind(sess);
  sess.parseDataMessage = (m) => {
    const ms = mitschnitt.get(sn);
    if (ms && m.type === 3) { ms.teile.push(Buffer.from(m.data)); ms.letzte = Date.now(); }
    return origParse(m);
  };
  const origData = sess.handleData.bind(sess);
  sess.handleData = (m) => {
    const ms = mitschnitt.get(sn);
    if (ms) {
      if (m.commandId === 1024 && m.data?.length >= 14) { ms.code = m.data.subarray(4, 14).toString("latin1"); ms.letzte = Date.now(); }
      if (m.commandId === 1304) ms.fertig = true;
    }
    return origData(m);
  };
}

function zerlege(buf) {
  const pakete = [];
  let i = 0;
  while (i + 16 <= buf.length) {
    if (buf.toString("latin1", i, i + 4) !== "XZYH") { const j = buf.indexOf("XZYH", i + 1, "latin1"); if (j < 0) break; i = j; continue; }
    const cmd = buf.readUInt16LE(i + 4), len = buf.readUInt32LE(i + 6);
    if (i + 16 + len > buf.length) break;
    pakete.push({ cmd, data: buf.subarray(i + 16, i + 16 + len) });
    i += 16 + len;
  }
  return pakete;
}

function baueMp4(roh, sn, did, code, ziel) {
  const key = Buffer.from(getImageKey(sn, did, code), "utf-8").subarray(0, 16);
  const video = [], audio = [], ts = [];
  let hevc = true;
  for (const p of zerlege(roh)) {
    if (p.cmd === 1300 && p.data.length > 22) {
      const body = Buffer.from(p.data.subarray(22));
      if ((p.data.readUInt8(4) & 1) === 1 && body.length >= 128) {
        const d = createDecipheriv("aes-128-ecb", key, null); d.setAutoPadding(false);
        Buffer.concat([d.update(body.subarray(0, 128)), d.final()]).copy(body, 0);
        if (video.length === 0) hevc = (body.readUInt8(4) >> 1 & 0x3f) === 32; // VPS → HEVC, sonst H.264
      }
      video.push(body);
      ts.push(p.data.readUInt32LE(14));
    } else if (p.cmd === 1301 && p.data.length > 16) audio.push(p.data.subarray(16));
  }
  if (!video.length) throw new Error("keine Videoframes");
  const fps = ts.length > 1 && ts.at(-1) > ts[0] ? ((ts.length - 1) * 1000) / (ts.at(-1) - ts[0]) : 15;
  const tmp = join(HIER, "roh", "dl");
  mkdirSync(tmp, { recursive: true });
  const vDatei = join(tmp, hevc ? "v.hevc" : "v.h264"), aDatei = join(tmp, "a.aac"), mp4 = join(tmp, "out.mp4");
  writeFileSync(vDatei, Buffer.concat(video));
  writeFileSync(aDatei, Buffer.concat(audio));
  const ff = ["-y", "-loglevel", "error", "-fflags", "+genpts", "-f", hevc ? "hevc" : "h264", "-framerate", fps.toFixed(3), "-i", vDatei];
  if (audio.length) ff.push("-i", aDatei);
  ff.push("-c", "copy");
  if (hevc) ff.push("-tag:v", "hvc1");
  ff.push("-movflags", "+faststart", mp4);
  execFileSync("ffmpeg", ff);
  mkdirSync(join(ziel, ".."), { recursive: true });
  // erst als .part schreiben, dann umbenennen (rename über Laufwerksgrenzen geht nicht → kopieren)
  const teil = ziel + ".part";
  try { renameSync(mp4, ziel); } catch (e) {
    if (e.code !== "EXDEV") throw e;
    copyFileSync(mp4, teil); renameSync(teil, ziel); rmSync(mp4, { force: true });
  }
  rmSync(vDatei, { force: true }); rmSync(aDatei, { force: true });
  return { frames: video.length, fps, audio: audio.length };
}

async function ladeClip(st, dev, clip) {
  const sn = st.getSerial();
  const ms = { teile: [], code: null, letzte: Date.now(), fertig: false };
  mitschnitt.set(sn, ms);
  st.p2pSession.sendCommandWithString({ commandType: 1024, strValue: clip.storage_path, strValueSub: st.rawStation.member.admin_user_id, channel: dev.getChannel() },
    { command: { name: "deviceStartDownload", value: { path: clip.storage_path } } });
  const t0 = Date.now();
  // fertig: 1304 empfangen, oder 6 s keine neuen Daten nachdem welche kamen; max. 180 s
  while (true) {
    await warte(0.5);
    if (ms.fertig) { await warte(1); break; }
    if (ms.teile.length && Date.now() - ms.letzte > 6000) break;
    if (!ms.teile.length && Date.now() - t0 > 30000) break;
    if (Date.now() - t0 > 180000) break;
  }
  mitschnitt.delete(sn);
  if (!ms.code) throw new Error("kein Schlüssel-Code (Clip noch in Arbeit oder Pfad fehlt?)");
  if (!ms.teile.length) throw new Error("keine Daten");
  return { roh: Buffer.concat(ms.teile), code: ms.code };
}

// --- Index schon geladener Clips (damit verschobene/hochgeladene Clips nicht erneut geladen werden)
const INDEX = process.env.EUFY_INDEX || "";
const geladen = new Set(INDEX && existsSync(INDEX) ? readFileSync(INDEX, "utf8").split("\n").filter(Boolean) : []);
const merke = (k) => { if (INDEX) { appendFileSync(INDEX, k + "\n"); geladen.add(k); } };

// --- Hauptteil
const kompakt = (d) => d.replaceAll("-", "");
const stationen = (await eufy.getStations()).filter((s) => !KAMERA || s.getName() === KAMERA);
let ok = 0, vorhanden = 0, fehler = 0;
for (const st of stationen) {
  console.log(`\n${st.getName()}: verbinde …`);
  await verbindeStation(eufy, st);
  haken(st);
  const dev = await eufy.getDevice(st.getSerial());
  for (let d = new Date(`${VON}T12:00:00`); d <= new Date(`${BIS}T12:00:00`); d.setDate(d.getDate() + 1)) {
    const tag = d.toISOString().slice(0, 10);
    const clips = await clipsEinesTages(st, kompakt(tag));
    if (!clips.length) continue;
    console.log(`  ${tag}: ${clips.length} Clips`);
    for (const [i, c] of clips.entries()) {
      const ziel = join(ZIEL, c.start_time.slice(0, 10), `${st.getName()}_${c.start_time.slice(11).replaceAll(":", "")}.mp4`);
      const schluessel = `${st.getSerial()}:${c.record_id}`;
      if (existsSync(ziel) || geladen.has(schluessel)) { vorhanden++; continue; }
      process.stdout.write(`    [${i + 1}/${clips.length}] ${c.start_time.slice(11)} … `);
      try {
        let r;
        try { r = await ladeClip(st, dev, c); }
        catch (e) { await warte(3); r = await ladeClip(st, dev, c); } // ein zweiter Versuch
        const info = baueMp4(r.roh, st.getSerial(), st.rawStation.p2p_did, r.code, ziel);
        ok++;
        merke(schluessel);
        console.log(`ok (${info.frames} Bilder, ${info.fps.toFixed(1)} fps, ${info.audio ? "mit" : "ohne"} Ton)`);
      } catch (e) {
        fehler++;
        console.log(`FEHLER: ${e.message}`);
        if (!(await eufy.isStationConnected(st.getSerial()))) { await verbindeStation(eufy, st); haken(st); }
      }
    }
  }
}
console.log(`\nFertig: ${ok} geladen, ${vorhanden} schon vorhanden, ${fehler} Fehler.`);
eufy.close();
process.exit(0);
