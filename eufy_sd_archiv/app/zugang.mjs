// Gemeinsame Anmeldung: Passwort aus dem macOS-Schlüsselbund (Dienst process.env.EUFY_KEYCHAIN_SERVICE || "eufy-sd-archiv"),
// sonst aus EUFY_PASS oder per verdeckter Abfrage.
import pkg from "eufy-security-client";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import readline from "node:readline";

const { EufySecurity } = pkg;
export const HIER = dirname(fileURLToPath(import.meta.url));

export function frage(text, verdeckt = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (verdeckt) rl._writeToOutput = (s) => { if (s.includes(text)) rl.output.write(s); };
    rl.question(text, (a) => { rl.close(); if (verdeckt) process.stdout.write("\n"); resolve(a.trim()); });
  });
}

function ausSchluesselbund() {
  try {
    const user = execFileSync("security", ["find-generic-password", "-s", process.env.EUFY_KEYCHAIN_SERVICE || "eufy-sd-archiv"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
      .match(/"acct"<blob>="([^"]*)"/)?.[1];
    const pass = execFileSync("security", ["find-generic-password", "-s", process.env.EUFY_KEYCHAIN_SERVICE || "eufy-sd-archiv", "-w"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    return user && pass ? { user, pass } : null;
  } catch {
    return null;
  }
}

export async function anmelden({ logLevel = 4, logging, log } = {}) {
  const kb = ausSchluesselbund();
  const username = process.env.EUFY_USER || kb?.user || (await frage("Eufy-E-Mail: "));
  const password = process.env.EUFY_PASS || kb?.pass || (await frage("Eufy-Passwort: ", true));

  const persistentDir = process.env.EUFY_SESSION_DIR || join(HIER, ".eufy-sitzung");
  mkdirSync(persistentDir, { recursive: true });
  const eufy = await EufySecurity.initialize({
    username, password, country: process.env.EUFY_COUNTRY || "DE", language: "de", trustedDeviceName: "eufy-sd-archiv",
    persistentDir, p2pConnectionSetup: 0, pollingIntervalMinutes: 10, eventDurationSeconds: 10,
    acceptInvitations: true, logging: logging || { level: logLevel },
  }, log);

  const verbunden = new Promise((resolve, reject) => {
    eufy.on("connect", resolve);
    eufy.on("connection error", reject);
    eufy.on("tfa request", async () => {
      const code = await frage("2FA-Code aus der E-Mail von Eufy: ");
      eufy.connect({ verifyCode: code, force: false });
    });
    eufy.on("captcha request", async (id, captcha) => {
      const bild = join(HIER, "captcha.png");
      writeFileSync(bild, Buffer.from(captcha.replace(/^data:image\/\w+;base64,/, ""), "base64"));
      spawnSync("open", [bild]);
      const code = await frage(`Captcha (Bild geöffnet: ${bild}): `);
      eufy.connect({ captcha: { captchaCode: code, captchaId: id }, force: false });
    });
  });
  console.log("Melde bei Eufy an …");
  await eufy.connect();
  await verbunden;
  console.log("Angemeldet.");

  let geraete = [];
  for (let i = 0; i < 30 && !geraete.length; i++) {
    geraete = await eufy.getDevices();
    if (!geraete.length) await new Promise((r) => setTimeout(r, 1000));
  }
  return { eufy, geraete };
}

export async function verbindeStation(eufy, station) {
  if (await eufy.isStationConnected(station.getSerial())) return;
  const ok = new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("P2P-Verbindung Zeitüberschreitung")), 60000);
    eufy.on("station connect", (st) => { if (st.getSerial() === station.getSerial()) { clearTimeout(t); resolve(); } });
  });
  await eufy.connectToStation(station.getSerial());
  await ok;
}
