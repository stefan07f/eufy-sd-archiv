# Eufy SD-Archiv

Holt die Ereignis-Clips von der SD-Karte eigenständiger Eufy-Kameras (getestet: Floodlight Cam E340 / T8425, ohne HomeBase, ohne Cloud-Abo) und speichert sie als MP4 mit Ton, sortiert nach Tag:

    /media/eufy/2026-10-12/Haustuer_143025.mp4

Die Clips sind im Home-Assistant-Medienbrowser unter „Lokale Medien → eufy“ sichtbar.

## Optionen
- **email / password**: Eufy-Konto. Empfohlen: ein zweites Konto, dem die Kameras als Gast freigegeben sind.
- **land**: Region des Kontos (z. B. `DE`).
- **kameras**: Namen der Kameras wie in der Eufy-App; leer = alle.
- **start_datum**: optional, `JJJJ-MM-TT`. Beim ersten Start wird einmalig alles ab diesem Tag nachgeholt (alles, was noch auf der SD-Karte liegt). Danach läuft nur noch der regelmäßige Abgleich. Während des Nachholens werden fertige Clips alle 5 Minuten hochgeladen.
- **vorrang_von / vorrang_bis**: optional, `JJJJ-MM-TT`. Dieser Zeitraum wird beim Nachholen zuerst geholt (z. B. die wichtigen Wochen), danach der Rest ab `start_datum`. `vorrang_bis` leer = bis heute.
- **tage_rueckwirkend**: wie viele Tage bei jedem Durchlauf geprüft werden. Schon geladene Clips werden übersprungen.
- **intervall_minuten**: Abstand zwischen zwei regelmäßigen Durchläufen (Absicherung).
- **bei_ereignis**: `true` = ein Wächter bleibt mit Eufy verbunden und lädt nach jeder Bewegungs-/Personen-/Klingelmeldung (90 s später) die neuen Clips des Tages.
- **ziel**: lokaler Ordner (`/media/…` oder `/share/…`). Hier landen die Clips immer zuerst.
- **speicher**: `lokal`, `nextcloud` oder `gdrive`. Bei Nextcloud/Google Drive wird nach jedem Durchlauf hochgeladen.
- **lokal_behalten**: `true` = lokale Kopie bleibt; `false` = nach dem Upload lokal löschen. Schon geladene Clips merkt sich das Add-on in `/data/geladen.txt`, sie werden nicht erneut heruntergeladen.

### Nextcloud
- **nextcloud_url**: z. B. `https://cloud.example.org`
- **nextcloud_benutzer**: Benutzername
- **nextcloud_app_passwort**: ein App-Passwort (Nextcloud → Einstellungen → Sicherheit → „Neues App-Passwort“), nicht das Login-Passwort
- **nextcloud_ordner**: Zielordner in der Nextcloud, wird angelegt

### Google Drive
- **gdrive_token**: einmalig an einem Rechner mit rclone erzeugen: `rclone authorize "drive" "drive.file"` → im Browser anmelden → die ausgegebene JSON-Zeile `{"access_token":…}` komplett hier einfügen. Mit `drive.file` sieht das Add-on nur die eigenen hochgeladenen Dateien.
- **gdrive_ordner**: Zielordner in Google Drive

## Hinweis bei der ersten Anmeldung
Fordert Eufy einen Bestätigungscode an, schlägt die erste Anmeldung fehl (Log). Dann einmal am Rechner mit `node videos.mjs` anmelden oder den Code abwarten – die Sitzung wird unter `/data` gespeichert.

## Funktionsweise
- Liste: P2P `CMD_DATABASE_QUERY_LOCAL` (10017) mit `start_time: "0"`, tageweise, Blättern über `end_id`.
- Download: `CMD_DOWNLOAD_VIDEO` (1024); die Antwort enthält einen 10-stelligen Code, die Frames kommen auf Kanal 100+Kanal.
- Entschlüsselung: nur die ersten 128 Byte jedes Keyframes, AES-128-ECB, Schlüssel aus Seriennummer, P2P-ID und Code (wie bei den Vorschaubildern).
