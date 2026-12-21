#!/usr/bin/env bash
set -u
OPT=/data/options.json
opt() { jq -r "$1 // empty" "$OPT"; }

export EUFY_USER="$(opt .email)"
export EUFY_PASS="$(opt .password)"
export EUFY_COUNTRY="$(opt .land)"
export EUFY_SESSION_DIR=/data/eufy-sitzung
export EUFY_INDEX=/data/geladen.txt
START="$(opt .start_datum)"
END_DATUM="$(opt .end_datum)" # optionales Ende des Nachholens; leer = bis heute
VORRANG_VON="$(opt .vorrang_von)"
VORRANG_BIS="$(opt .vorrang_bis)"
TAGE="$(opt .tage_rueckwirkend)"
INTERVALL="$(opt .intervall_minuten)"
EREIGNIS="$(jq -r '.bei_ereignis' "$OPT")"
export EUFY_TRIGGER=/tmp/eufy-trigger
if [ "$(jq -r '.debug // false' "$OPT")" = "true" ]; then export EUFY_DEBUG_DIR=/share/eufy-debug; fi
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

lade() { # Argumente: Zeitraum-Parameter für videos.mjs
  if [ ${#KAMERAS[@]} -eq 0 ]; then
    node /app/videos.mjs "$@" --ziel "$ZIEL" < /dev/null
  else
    # alle gewählten Kameras in einem Lauf – videos.mjs lädt sie parallel
    local K_ARGS=()
    for K in "${KAMERAS[@]}"; do K_ARGS+=(--kamera "$K"); done
    node /app/videos.mjs "$@" "${K_ARGS[@]}" --ziel "$ZIEL" < /dev/null
  fi
}

hochladen() {
  [ -z "$REMOTE" ] && return
  if [ "$BEHALTEN" = "true" ]; then
    rclone copy "$ZIEL" "$REMOTE" --exclude "*.part" --exclude "*.tmp" && echo "Upload nach ${REMOTE} ok"
  else
    rclone move "$ZIEL" "$REMOTE" --exclude "*.part" --exclude "*.tmp" --delete-empty-src-dirs && echo "Verschoben nach ${REMOTE}"
  fi
}

# --- Einmaliges Nachholen ab start_datum (danach gemerkt in /data)
if [ -n "$START" ] && [ ! -f "/data/nachgeholt_${START}_${END_DATUM}" ]; then
  echo "[$(date '+%F %T')] Hole ${START} bis ${END_DATUM:-heute} nach (einmalig, kann Stunden dauern)"
  # fertige Clips laufend hochladen, nicht erst am Ende (*.part wird ausgelassen)
  UPLOADER=""
  if [ -n "$REMOTE" ]; then
    ( while true; do sleep 300; hochladen; done ) &
    UPLOADER=$!
  fi
  # optional zuerst einen Vorrang-Zeitraum holen; schon geladene Clips überspringt der zweite Lauf
  if [ -n "$VORRANG_VON" ]; then
    echo "[$(date '+%F %T')] Zuerst Vorrang-Zeitraum ${VORRANG_VON} bis ${VORRANG_BIS:-heute}"
    lade --von "$VORRANG_VON" --bis "${VORRANG_BIS:-$(date +%F)}"
  fi
  if lade --von "$START" --bis "${END_DATUM:-$(date +%F)}"; then touch "/data/nachgeholt_${START}_${END_DATUM}"
  else echo "[$(date '+%F %T')] Nachholen: noch fehlgeschlagene oder unvollständige Clips – neuer Versuch alle 6 Stunden"; fi
  date +%s > /data/nachholen_letzter_versuch
  [ -n "$UPLOADER" ] && kill "$UPLOADER" 2>/dev/null
  hochladen
fi

# --- Wächter für Ereignisse (eigene Sitzung, damit er dem Download nicht in die Quere kommt)
if [ "$EREIGNIS" = "true" ]; then
  ( while true; do EUFY_SESSION_DIR=/data/eufy-sitzung-waechter node /app/wache.mjs < /dev/null; sleep 30; done ) &
fi

while true; do
  # Nachholen wiederholen, solange alte Clips fehlen oder unvollständig sind (höchstens alle 6 Stunden)
  if [ -n "$START" ] && [ ! -f "/data/nachgeholt_${START}_${END_DATUM}" ] \
     && [ $(( $(date +%s) - $(cat /data/nachholen_letzter_versuch 2>/dev/null || echo 0) )) -ge 21600 ]; then
    echo "[$(date '+%F %T')] Nachholen ab ${START}: erneuter Versuch für offene Clips"
    lade --von "$START" --bis "${END_DATUM:-$(date +%F)}" && touch "/data/nachgeholt_${START}_${END_DATUM}"
    date +%s > /data/nachholen_letzter_versuch
    hochladen
  fi
  echo "[$(date '+%F %T')] Abgleich der letzten ${TAGE} Tage"
  rm -f "$EUFY_TRIGGER"
  lade --tage "$TAGE"
  hochladen
  echo "[$(date '+%F %T')] Nächster Abgleich in ${INTERVALL} Minuten oder nach einem Ereignis"
  ENDE=$(( $(date +%s) + INTERVALL * 60 ))
  while [ "$(date +%s)" -lt "$ENDE" ]; do
    if [ -f "$EUFY_TRIGGER" ]; then
      echo "[$(date '+%F %T')] Ereignis: $(cat "$EUFY_TRIGGER") – warte 90 s, bis der Clip fertig ist"
      sleep 90
      # weitere Ereignisse in der Wartezeit sammeln sich in derselben Datei
      rm -f "$EUFY_TRIGGER"
      lade --tage 1
      hochladen
    fi
    sleep 10
  done
done
