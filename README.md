# Eufy SD-Archiv

Lädt Ereignis-Clips von der **SD-Karte eigenständiger Eufy-Kameras** (ohne HomeBase, ohne Cloud-Abo) per P2P herunter, entschlüsselt sie und speichert sie als MP4 mit Ton – lokal, in Nextcloud oder Google Drive. Getestet mit der Floodlight Cam E340 (T8425).

Als **Home-Assistant-Add-on**: Einstellungen → Add-ons → Add-on-Store → ⋮ → Repositories → `https://github.com/stefan07f/eufy-sd-archiv` hinzufügen, dann „Eufy SD-Archiv“ installieren. Details in [DOCS.md](eufy_sd_archiv/DOCS.md).

Als **Kommandozeile** (Node ≥ 22, ffmpeg):

```bash
cd eufy_sd_archiv/app && npm ci
EUFY_USER=… EUFY_PASS=… node videos.mjs --von 2026-10-01 --bis 2026-10-31 --ziel ./clips
```

Basiert auf [bropat/eufy-security-client](https://github.com/bropat/eufy-security-client); Protokolldetails aus [mega-yfue/eufy-sdk#385](https://github.com/mega-yfue/eufy-sdk/issues/385). Nur für eigene Kameras und das eigene Konto gedacht.
