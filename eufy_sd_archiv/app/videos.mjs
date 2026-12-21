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

import { writeFileSync, mkdirSync, existsSync, renameSync, rmSync, readFileSync, appendFileSync, copyFileSync, statSync, readdirSync } from "node:fs";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createDecipheriv } from "node:crypto";
import { createRequire } from "node:module";
import { join, dirname } from "node:path";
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
// --kamera darf mehrfach vorkommen; ohne Angabe alle Kameras
const KAMERAS = args.flatMap((a, i) => (a === "--kamera" && args[i + 1] ? [args[i + 1]] : []));
const ZIEL = arg("--ziel", join(process.cwd(), "clips"));
if (!VON || !BIS) { console.error("Aufruf: node videos.mjs (--von JJJJ-MM-TT --bis JJJJ-MM-TT | --tage N) [--kamera NAME] [--ziel ORDNER]"); process.exit(1); }
const warte = (s) => new Promise((r) => setTimeout(r, s * 1000));
// asynchron, damit die zweite Kamera während ffmpeg/ffprobe weiter Daten empfängt
const execFileP = promisify(execFile);

// --- Debug-Log: Antworten auf 10017 (Liste) abgreifen
const listAntwort = new Map(); // stationSN -> letzte Antwort (beide Kameras listen parallel)
const log = {
  trace() {}, info() {}, warn() {}, error() {},
  debug: (...a) => { for (const x of a) if (x && typeof x.payload === "string" && x.payload.includes('"cmd":10017')) { try { listAntwort.set(x.stationSN, JSON.parse(x.payload)); } catch {} } },
};
const { eufy } = await anmelden({ logging: { level: 4, categories: [{ category: "p2p", level: 1 }] }, log });

function listeAbfrage(st, tag, startTime) {
  return new Promise((resolve) => {
    listAntwort.delete(st.getSerial());
    st.p2pSession.sendCommandWithStringPayload({
      commandType: 1350,
      value: JSON.stringify({ account_id: st.rawStation.member.admin_user_id, cmd: 1306, mChannel: 0, mValue3: 0,
        payload: { cmd: 10017, table: "history_record_info", transaction: `${Date.now()}`,
          payload: { count: 20, detection_type: 0, event_type: 0, flag: 0, start_date: tag, end_date: tag, start_time: startTime, storage_cloud: -1, ai_type: 0 } } }),
      channel: 0,
    }, { command: { name: "stationDatabaseQueryLocal" } });
    const t0 = Date.now();
    const iv = setInterval(() => {
      if (listAntwort.has(st.getSerial())) { clearInterval(iv); resolve(listAntwort.get(st.getSerial())); }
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
  // Die Bibliothek erkennt die Download-Daten auf Kanal 100+n nicht, hält den Download nach 5 s für eingeschlafen
  // und schickt CMD_DOWNLOAD_CANCEL (1051) – dadurch kamen nur ~10 s je Clip an. Während eines Mitschnitts unterdrücken.
  const origEnd = sess.endStream.bind(sess);
  sess.endStream = (dt, stop) => { if (dt === 3 && mitschnitt.has(sn)) return; return origEnd(dt, stop); };
  sess.__sdArchivEnde = () => origEnd(3, false);
  const origData = sess.handleData.bind(sess);
  sess.handleData = (m) => {
    const ms = mitschnitt.get(sn);
    if (ms) {
      if (m.commandId === 1024 && m.data?.length >= 14) { ms.code = m.data.subarray(4, 14).toString("latin1"); ms.codes.push(ms.code); ms.letzte = Date.now(); }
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

// Anteil der erwarteten Bilder, ab dem ein Clip als vollständig gilt (frame_num zählt teils ein paar Bilder mehr/weniger)
const VOLL = 0.98;

// erwartete Bildzahl aus der Clip-Länge (ca. 15 fps); 0 wenn unbekannt
function sollBilder(c) {
  if (Number(c.frame_num) > 0) return Number(c.frame_num);
  const a = Date.parse(c.start_time.replace(" ", "T")), e = Date.parse(String(c.end_time || "").replace(" ", "T"));
  return a && e && e > a ? Math.round(((e - a) / 1000) * 15) : 0;
}

// Bildzahl einer vorhandenen MP4 (aus dem Header, schnell); bei Fehler über die Dateigröße schätzen (~17 KB/Bild)
async function bilderInDatei(datei) {
  try {
    const n = Number((await execFileP("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", datei])).stdout.trim());
    if (n > 0) return n;
  } catch {}
  return statSync(datei).size / 17000;
}

const NAL_START = Buffer.from([0, 0, 1]);
const entschluessle128 = (body, key) => {
  const d = createDecipheriv("aes-128-ecb", key, null); d.setAutoPadding(false);
  return Buffer.concat([d.update(body.subarray(0, 128)), d.final()]);
};
const schluesselAus = (sn, did, code) => Buffer.from(getImageKey(sn, did, code), "utf-8").subarray(0, 16);
const schluesselKandidaten = (r, sn, did) => [...new Set([r.code, ...r.codes])].map((code) => ({ name: `Code ${code}`, key: schluesselAus(sn, did, code) }));

// Codec des Keyframes, wenn in dessen ersten 128 Byte ein Parametersatz steht (HEVC-VPS 32 / H.264-SPS 7);
// Start-Code mit 3 oder 4 Byte, davor darf ein AUD/SEI stehen. Sonst null.
function parametersatzCodec(body) {
  const kopf = body.subarray(0, 128);
  for (let i = kopf.indexOf(NAL_START); i >= 0 && i + 3 < kopf.length; i = kopf.indexOf(NAL_START, i + 1)) {
    const nal = kopf[i + 3];
    if (((nal >> 1) & 0x3f) === 32) return "hevc";
    if ((nal & 0x1f) === 7) return "h264";
  }
  return null;
}

// Frames eines Mitschnitts entschlüsseln; Video beginnt erst am ersten Keyframe mit Parametersätzen, sonst kann ffmpeg nicht dekodieren
function dekodiere(roh, key) {
  const video = [], audio = [], ts = [];
  let codec = null, verschluesselt = null;
  for (const p of zerlege(roh)) {
    if (p.cmd === 1300 && p.data.length > 22) {
      const body = Buffer.from(p.data.subarray(22));
      const schluesselbild = (p.data.readUInt8(4) & 1) === 1 && body.length >= 128;
      // Manche Kameras (z. B. die Türklingel T8214 mit H.264) senden Clips im Klartext und melden dann den Code 0000000000;
      // Entschlüsseln würde einen gültigen Keyframe zerstören. Pro Clip am ersten Keyframe entscheiden.
      if (schluesselbild && verschluesselt === null) verschluesselt = !parametersatzCodec(body);
      if (schluesselbild && verschluesselt) entschluessle128(body, key).copy(body, 0);
      if (video.length === 0) {
        codec = schluesselbild ? parametersatzCodec(body) : null;
        if (!codec) continue;
      }
      video.push(body);
      ts.push(p.data.readUInt32LE(14));
    } else if (p.cmd === 1301 && p.data.length > 16) audio.push(p.data.subarray(16));
  }
  return { video, audio, ts, hevc: codec !== "h264" };
}

// Probiert zuerst den zuletzt gemeldeten Code, dann die übrigen 1024-Antworten dieses Downloads
// (eine verspätete Antwort eines abgebrochenen Downloads würde sonst den richtigen Code überschreiben)
function dekodiereClip(r, sn, did) {
  let d = null;
  for (const [i, k] of schluesselKandidaten(r, sn, did).entries()) {
    d = dekodiere(r.roh, k.key);
    if (d.video.length) {
      if (i > 0) console.log(`    Hinweis: ${k.name} passt (Codes dieses Downloads: ${r.codes.join(", ")})`);
      return d;
    }
  }
  return d;
}

// Diagnose für Clips ohne dekodierbares Video: eine Zeile im Log, bei EUFY_DEBUG_DIR zusätzlich der Rohmitschnitt (max. DEBUG_MAX Dateien)
const DEBUG_DIR = process.env.EUFY_DEBUG_DIR || "";
const DEBUG_MAX = 20;
function diagnose(r, sn, did, name, clip) {
  const cmds = {}, schluesselbilder = [];
  let pakete = 0, gelesen = 0;
  for (const p of zerlege(r.roh)) {
    pakete++; gelesen += 16 + p.data.length;
    cmds[p.cmd] = (cmds[p.cmd] || 0) + 1;
    if (p.cmd === 1300 && p.data.length >= 22 + 128 && (p.data.readUInt8(4) & 1) && schluesselbilder.length < 3) {
      const body = p.data.subarray(22);
      schluesselbilder.push({
        groesse: body.length, kopf: p.data.subarray(0, 22).toString("hex"), roh: body.subarray(0, 16).toString("hex"),
        entschluesselt: Object.fromEntries(schluesselKandidaten(r, sn, did).map((k) => [k.name, entschluessle128(body, k.key).subarray(0, 8).toString("hex")])),
      });
    }
  }
  const satz = Object.fromEntries(["cipher_id", "encrypt_mode", "frame_num", "start_time", "end_time"].map((k) => [k, clip[k]]));
  console.log(`    DIAG ${name}: satz=${JSON.stringify(satz)}, ${r.roh.length} Byte, ${pakete} Pakete (${gelesen} Byte lesbar), cmds=${JSON.stringify(cmds)}, codes=${JSON.stringify(r.codes)}, keyframes=${JSON.stringify(schluesselbilder)}`);
  if (!DEBUG_DIR) return;
  mkdirSync(DEBUG_DIR, { recursive: true });
  writeFileSync(join(DEBUG_DIR, `${name}_${Date.now()}.bin`), r.roh);
  const alt = readdirSync(DEBUG_DIR).filter((f) => f.endsWith(".bin")).sort();
  for (const f of alt.slice(0, Math.max(0, alt.length - DEBUG_MAX))) rmSync(join(DEBUG_DIR, f), { force: true });
}

async function baueMp4({ video, audio, ts, hevc }, sn, ziel) {
  if (!video.length) throw new Error("keine dekodierbaren Videoframes (kein Keyframe mit VPS/SPS)");
  const fps = ts.length > 1 && ts.at(-1) > ts[0] ? ((ts.length - 1) * 1000) / (ts.at(-1) - ts[0]) : 15;
  const tmp = join(HIER, "roh", "dl", sn); // je Kamera eigener Ordner (parallel)
  mkdirSync(tmp, { recursive: true });
  const vDatei = join(tmp, hevc ? "v.hevc" : "v.h264"), aDatei = join(tmp, "a.aac"), mp4 = join(tmp, "out.mp4");
  writeFileSync(vDatei, Buffer.concat(video));
  writeFileSync(aDatei, Buffer.concat(audio));
  const ff = ["-y", "-loglevel", "error", "-fflags", "+genpts", "-f", hevc ? "hevc" : "h264", "-framerate", fps.toFixed(3), "-i", vDatei];
  if (audio.length) ff.push("-i", aDatei);
  ff.push("-c", "copy");
  if (hevc) ff.push("-tag:v", "hvc1");
  ff.push("-movflags", "+faststart", mp4);
  await execFileP("ffmpeg", ff);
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
  const ms = { teile: [], code: null, codes: [], letzte: Date.now(), fertig: false };
  mitschnitt.set(sn, ms);
  st.p2pSession.sendCommandWithString({ commandType: 1024, strValue: clip.storage_path, strValueSub: st.rawStation.member.admin_user_id, channel: dev.getChannel() },
    { command: { name: "deviceStartDownload", value: { path: clip.storage_path } } });
  const t0 = Date.now();
  // fertig: 1304 (Download fertig) empfangen, oder 10 s keine neuen Daten nachdem welche kamen; max. 180 s
  while (true) {
    await warte(0.5);
    if (ms.fertig) { await warte(1); break; }
    if (ms.teile.length && Date.now() - ms.letzte > 10000) break;
    if (!ms.teile.length && Date.now() - t0 > 30000) break;
    if (Date.now() - t0 > 180000) break;
  }
  mitschnitt.delete(sn);
  try { st.p2pSession.__sdArchivEnde?.(); } catch {}
  // ohne 1304 hält die Kamera den Download evtl. noch für offen und nimmt keinen neuen an → ausdrücklich abbrechen
  if (!ms.fertig) {
    try {
      st.p2pSession.sendCommandWithInt({ commandType: 1051, value: dev.getChannel(), strValueSub: st.rawStation.member.admin_user_id, channel: dev.getChannel() },
        { command: { name: "deviceCancelDownload" } });
    } catch {}
    await warte(2);
  }
  if (!ms.code) throw new Error("kein Schlüssel-Code (Clip noch in Arbeit oder Pfad fehlt?)");
  if (!ms.teile.length) throw new Error("keine Daten");
  return { roh: Buffer.concat(ms.teile), code: ms.code, codes: ms.codes };
}

// Kamera neu starten, wenn sie Downloads annimmt, aber nichts mehr schickt (hängt nach Stunden Dauerbetrieb)
async function kameraNeustart(st) {
  console.log(`    ${st.getName()} liefert keine Daten mehr – starte die Kamera neu und warte 2 min …`);
  try { st.rebootHUB(); } catch (e) { console.log(`    Neustart nicht möglich: ${e.message}`); return false; }
  await warte(120);
  for (let i = 0; i < 12 && !(await eufy.isStationConnected(st.getSerial())); i++) await warte(10);
  try { await verbindeStation(eufy, st); } catch (e) { console.log(`    Verbindung nach Neustart: ${e.message}`); }
  return true;
}

// --- Index schon geladener Clips (damit verschobene/hochgeladene Clips nicht erneut geladen werden)
const INDEX = process.env.EUFY_INDEX || "";
const geladen = new Set(INDEX && existsSync(INDEX) ? readFileSync(INDEX, "utf8").split("\n").filter(Boolean) : []);
const merke = (k) => { if (INDEX) { appendFileSync(INDEX, k + "\n"); geladen.add(k); } };

function schreibeAtomar(datei, obj) {
  mkdirSync(dirname(datei), { recursive: true });
  writeFileSync(datei + ".tmp", JSON.stringify(obj, null, 1));
  renameSync(datei + ".tmp", datei);
}
// Runden je Tag: fehlgeschlagene Clips werden direkt im Anschluss erneut versucht
const RUNDEN = 3;

// --- Status je Tag: <ziel>/<datum>/_status.json, je Kamera. Ein Tag ist fertig, wenn ok == erwartet und
// die Listen unvollstaendig/fehlt leer sind; fertig heißt: in_arbeit false und ok + aufgegeben = erwartet.
function schreibeStatus(tag, name, st) {
  const datei = join(ZIEL, tag, "_status.json");
  let alle = {};
  try { alle = JSON.parse(readFileSync(datei, "utf8")); } catch {}
  alle[name] = { ...st, stand: new Date().toISOString().slice(0, 19) };
  schreibeAtomar(datei, alle); // synchron, daher kein Durcheinander zwischen den parallel laufenden Kameras
}

// --- Hauptteil
const kompakt = (d) => d.replaceAll("-", "");
const datumDE = (d) => `${d.slice(8)}.${d.slice(5, 7)}.${d.slice(0, 4)}`; // Log in deutscher Schreibweise (TT.MM.JJJJ)
const stationen = (await eufy.getStations()).filter((s) => !KAMERAS.length || KAMERAS.includes(s.getName()));
let ok = 0, vorhanden = 0, fehler = 0, unvollstaendig = 0;
// Jede Kamera ist eine eigene Station mit eigener P2P-Verbindung → alle gleichzeitig abarbeiten
async function ladeStation(st) {
  const name = st.getName();
  console.log(`${name}: verbinde …`);
  await verbindeStation(eufy, st);
  haken(st);
  const dev = await eufy.getDevice(st.getSerial());
  let fehlerserie = 0, neustarts = 0; // Fehler hintereinander; Neustarts je Lauf begrenzt (kaputte Karte ≠ hängende Kamera)
  for (let d = new Date(`${VON}T12:00:00`); d <= new Date(`${BIS}T12:00:00`); d.setDate(d.getDate() + 1)) {
    const tag = d.toISOString().slice(0, 10);
    const clips = await clipsEinesTages(st, kompakt(tag));
    if (!clips.length) continue;
    console.log(`  ${name} ${datumDE(tag)}: ${clips.length} Clips`);
    const status = { erwartet: clips.length, ok: 0, unvollstaendig: [], fehlt: [], aufgegeben: [], in_arbeit: true };
    schreibeStatus(tag, name, status);
    // Ein Clip: null = vollständig (oder schon da), sonst { art: "fehlt" | "unvollstaendig", text, grund }
    async function ladeEinen(c, i) {
      const ziel = join(ZIEL, c.start_time.slice(0, 10), `${st.getName()}_${c.start_time.slice(11).replaceAll(":", "")}.mp4`);
      const schluessel = `${st.getSerial()}:${c.record_id}`;
      const soll = sollBilder(c);
      const zeit = c.start_time.slice(11);
      // vorhandene Datei mit weniger als VOLL der erwarteten Bilder wird neu geladen
      const alt = existsSync(ziel) && soll >= 45 ? await bilderInDatei(ziel) : 0;
      const rumpf = alt > 0 && alt < soll * VOLL;
      if (!rumpf && (existsSync(ziel) || geladen.has(schluessel))) { vorhanden++; status.ok++; return null; }
      // eine Zeile je Clip (Ausgaben beider Kameras würden sich sonst mischen)
      const kopf = `    ${name} ${tag.slice(8)}.${tag.slice(5, 7)}. [${i + 1}/${clips.length}] ${zeit}${rumpf ? " (neu, war unvollständig)" : ""} …`;
      try {
        // bis zu 3 Versuche; ein Versuch gilt als vollständig, wenn er mind. VOLL der erwarteten Bilder liefert
        let best = null, letzterFehler = null;
        for (let v = 1; v <= 3; v++) {
          try {
            const r = await ladeClip(st, dev, c);
            const d = dekodiereClip(r, st.getSerial(), st.rawStation.p2p_did);
            const n = d.video.length;
            if (!n) diagnose(r, st.getSerial(), st.rawStation.p2p_did, `${st.getSerial()}_${c.record_id}`, c);
            if (!best || n > best.n) best = { d, n };
            if (n >= soll * VOLL) break;
          } catch (e) { letzterFehler = e; }
          await warte(3);
        }
        if (!best) throw letzterFehler;
        fehlerserie = 0;
        // eine bessere vorhandene Datei nie durch eine schlechtere ersetzen
        if (alt > 0 && alt >= best.n) {
          console.log(`${kopf} nicht besser als vorhanden (${best.n}/${soll}, Datei ${Math.round(alt)})`);
          return { art: "unvollstaendig", text: `${zeit} ${Math.round(alt)}/${soll}`, grund: "Kamera liefert nicht mehr Bilder" };
        }
        const info = await baueMp4(best.d, st.getSerial(), ziel);
        ok++;
        const ganz = info.frames >= soll * VOLL;
        console.log(`${kopf} ${ganz ? "ok" : "UNVOLLSTÄNDIG"} (${info.frames}/${soll} Bilder, ${info.fps.toFixed(1)} fps, ${info.audio ? "mit" : "ohne"} Ton)`);
        if (ganz) { merke(schluessel); status.ok++; return null; }
        return { art: "unvollstaendig", text: `${zeit} ${info.frames}/${soll}`, grund: "Kamera liefert nicht mehr Bilder" };
      } catch (e) {
        console.log(`${kopf} FEHLER: ${e.message}`);
        if (!(await eufy.isStationConnected(st.getSerial()))) { await verbindeStation(eufy, st); haken(st); }
        if (++fehlerserie >= 3 && neustarts < 3) {
          neustarts++; fehlerserie = 0;
          if (await kameraNeustart(st)) haken(st);
        }
        return { art: "fehlt", text: zeit, grund: e.message };
      }
    }
    // Runde 1: alle Clips; Runden 2 und 3: nur die fehlgeschlagenen/unvollständigen, gleich im Anschluss
    let liste = clips.map((c, i) => ({ c, i }));
    for (let runde = 1; runde <= RUNDEN && liste.length; runde++) {
      if (runde > 1) {
        console.log(`  ${name} ${datumDE(tag)}: ${liste.length} Clip(s) erneut (Runde ${runde}/${RUNDEN})`);
        status.fehlt = []; status.unvollstaendig = [];
        await warte(10);
      }
      const nochOffen = [];
      for (const { c, i } of liste) {
        const r = await ladeEinen(c, i);
        if (r) { nochOffen.push({ c, i, ...r }); status[r.art].push(r.text); }
        schreibeStatus(tag, name, status);
      }
      liste = nochOffen;
    }
    // was nach allen Runden offen ist, wird für diesen Lauf aufgegeben (der Tag gilt damit als abgeschlossen);
    // spätere Läufe versuchen es trotzdem weiter und tragen es bei Erfolg als ok ein
    for (const r of liste) {
      if (r.art === "fehlt") fehler++; else unvollstaendig++;
      status.aufgegeben.push(`${r.text} (${r.grund})`);
    }
    status.fehlt = []; status.unvollstaendig = [];
    status.in_arbeit = false;
    schreibeStatus(tag, name, status);
  }
}
await Promise.all(stationen.map((st) => ladeStation(st).catch((e) => { fehler++; console.log(`${st.getName()}: abgebrochen – ${e.message}`); })));
console.log(`\nFertig: ${ok} geladen, ${vorhanden} schon vorhanden, ${unvollstaendig} unvollständig, ${fehler} Fehler.`);
eufy.close();
// Exit 2 = es ist noch etwas offen (run.sh wiederholt das Nachholen dann später)
process.exit(fehler || unvollstaendig ? 2 : 0);
