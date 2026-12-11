#!/usr/bin/env node
// Bleibt mit Eufy verbunden und schreibt bei jedem Ereignis (Bewegung, Person, Fahrzeug, Klingel)
// eine Trigger-Datei. run.sh startet daraufhin – nach einer kurzen Wartezeit, bis der Clip fertig
// geschrieben ist – einen Abgleich des heutigen Tages.
import { writeFileSync } from "node:fs";
import { anmelden } from "./zugang.mjs";

const TRIGGER = process.env.EUFY_TRIGGER || "/tmp/eufy-trigger";
const { eufy } = await anmelden();
const melde = (art) => (device, state) => {
  if (state === false) return;
  const zeile = `${new Date().toISOString()} ${art} ${device?.getName?.() || ""}`;
  console.log(`Ereignis: ${zeile}`);
  writeFileSync(TRIGGER, zeile + "\n");
};
for (const [ev, art] of [["device motion detected", "Bewegung"], ["device person detected", "Person"], ["device vehicle detected", "Fahrzeug"], ["device rings", "Klingel"]]) eufy.on(ev, melde(art));
eufy.on("push connect", () => console.log("Wächter: Push-Verbindung steht"));
eufy.on("close", () => { console.log("Wächter: Verbindung getrennt, beende"); process.exit(1); });
console.log("Wächter: warte auf Ereignisse …");
setInterval(() => {}, 1 << 30);
