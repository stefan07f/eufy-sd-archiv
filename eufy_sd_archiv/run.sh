#!/usr/bin/env bash
set -u
OPT=/data/options.json
opt() { jq -r "$1 // empty" "$OPT"; }

export EUFY_USER="$(opt .email)"
export EUFY_PASS="$(opt .password)"
export EUFY_COUNTRY="$(opt .land)"
export EUFY_SESSION_DIR=/data/eufy-sitzung
export EUFY_INDEX=/data/geladen.txt
TAGE="$(opt .tage_rueckwirkend)"
INTERVALL="$(opt .intervall_minuten)"
ZIEL="$(opt .ziel)"
SPEICHER="$(opt .speicher)"
BEHALTEN="$(jq -r '.lokal_behalten' "$OPT")"
mkdir -p "$ZIEL" "$EUFY_SESSION_DIR"
mapfile -t KAMERAS < <(jq -r '.kameras[]?' "$OPT")

# --- rclone-Ziel einrichten
export RCLONE_CONFIG=/data/rclone.conf
REMOTE=""
case "$SPEICHER" in
  nextcloud)
    URL="$(opt .nextcloud_url)"; URL="${URL%/}"
    NCUSER="$(opt .nextcloud_benutzer)"
    rclone config create nc webdav \
      url="${URL}/remote.php/dav/files/${NCUSER}" vendor=nextcloud \
      user="$NCUSER" pass="$(opt .nextcloud_app_passwort)" --obscure --non-interactive >/dev/null
    REMOTE="nc:$(opt .nextcloud_ordner)"
    ;;
  gdrive)
    rclone config create gd drive scope=drive.file token="$(opt .gdrive_token)" --non-interactive >/dev/null
    REMOTE="gd:$(opt .gdrive_ordner)"
    ;;
esac
[ -n "$REMOTE" ] && echo "Speicherziel: ${REMOTE} (lokal behalten: ${BEHALTEN})" || echo "Speicherziel: ${ZIEL}"

while true; do
  echo "[$(date '+%F %T')] Abgleich der letzten ${TAGE} Tage"
  if [ ${#KAMERAS[@]} -eq 0 ]; then
    node /app/videos.mjs --tage "$TAGE" --ziel "$ZIEL" < /dev/null
  else
    for K in "${KAMERAS[@]}"; do node /app/videos.mjs --tage "$TAGE" --kamera "$K" --ziel "$ZIEL" < /dev/null; done
  fi
  if [ -n "$REMOTE" ]; then
    if [ "$BEHALTEN" = "true" ]; then
      rclone copy "$ZIEL" "$REMOTE" --ignore-existing --stats-one-line --stats 0 && echo "Upload nach ${REMOTE} ok"
    else
      rclone move "$ZIEL" "$REMOTE" --ignore-existing --delete-empty-src-dirs --stats-one-line --stats 0 && echo "Verschoben nach ${REMOTE}"
    fi
  fi
  echo "[$(date '+%F %T')] Nächster Abgleich in ${INTERVALL} Minuten"
  sleep $(( INTERVALL * 60 ))
done
