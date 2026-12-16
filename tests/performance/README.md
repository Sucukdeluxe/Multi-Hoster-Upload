# Lasttest für die Upload-Queue

Die Messung verwendet eine unsichtbare, stummgeschaltete Electron-Instanz mit eigenem Profil. Uploads und MEGA-Downloads laufen gegen einen HTTP-Server auf 127.0.0.1. Die Dateien, Konten und Verlaufsdaten sind synthetisch. Der Test verwendet den Upload-Manager, das Lesen und Senden der Multipart-Daten, die MEGA-Entschlüsselung, den Ordner-Monitor, die IPC-Verbindung und die atomare Warteschlangendatei der Anwendung.

## Ausführen

Vorausgesetzt werden Windows, Node.js 24, ein lokales Laufwerk mit Hardlink-Unterstützung und mindestens 16 GiB freier Platz für das Standardprofil. Im Projektverzeichnis zuerst die normalen Abhängigkeiten installieren. Playwright benötigt für diesen Test keinen eigenen Browser.

```powershell
npm.cmd ci
npm.cmd install --prefix .artifacts/perf-tools --no-audit --no-fund --ignore-scripts playwright-core@1.66.0
$env:NODE_PATH = (Resolve-Path .artifacts/perf-tools/node_modules).Path
node tests/performance/run.cjs --tag=lauf1
node tests/performance/run.cjs --tag=lauf2
node tests/performance/run.cjs --tag=lauf3
node tests/performance/report.cjs .artifacts/perf/lauf1.json .artifacts/perf/lauf2.json .artifacts/perf/lauf3.json
```

Der Standardlauf dauert nach dem Aufwärmen 48 Sekunden. Vier Durchgänge beginnen mit 1.536 Jobs, 75 parallelen Uploads auf drei Hoster, sechs MEGA-Downloads, 36.000 Verlaufseinträgen und 240 Unterordnern. Pro Durchgang treffen zwölf neue Dateien über den Ordner-Monitor ein. Zusätzlich laufen vier explizite Auftragserweiterungen, acht erzwungene Speicherungen und wiederholte Fortschrittsmeldungen im Abstand von 50 ms. Der Treiber prüft die getrennte Auswahl in beiden Tabellen, Kontextmenüs, Suche, Filter, Tabs, Fenster- und Spaltenbreiten, Abbruch, Wiederholung und Löschen. Am Schluss pausiert er die Automatik und vergleicht den gespeicherten Zustand nach Abwicklung der Uploads mit dem Renderer.

Für den Vergleich beider Stände dasselbe Skript und dieselbe Laufzeitumgebung mit `--root=<Quellverzeichnis>` und jeweils eigenem `--tag` verwenden. Beide Stände brauchen die gleiche Verzeichnistiefe und möglichst gleich lange Pfade. `--out=<Verzeichnis>` legt die Ausgabe fest. Pro Durchlauf entsteht eine Datei mit der Endung `.json`. Der Zwischenstand `-active.json` enthält nur den aktiven Lastabschnitt. Die Berichte getrennt pro Stand erzeugen. Das Skript löscht sein eigenes temporäres Profil nach dem Lauf. `--keep=1` behält die Testdaten zur Diagnose.

| Option | Standard | Bedeutung |
| --- | ---: | --- |
| `--cycles` | 4 | Durchgänge von je 12 Sekunden |
| `--localFiles` / `--megaFiles` | 256 / 256 | Quelldateien für je drei Ziele |
| `--upMB` / `--downMB` | 700 / 150 | Angebotene Last in dezimalen MB/s |
| `--upSize` / `--downSize` | 512 / 192 | Größe der großen Uploads und der Downloads in MiB |
| `--history` / `--watched` | 12.000 / 240 | Dateien im Verlauf und Unterordner des überwachten Verzeichnisses |
| `--latency` | 0 | Zusätzliche Wartezeit in ms vor jedem Sync der Warteschlangendatei |
| `--relays` | 0 | Anzahl lokaler HTTP-Endpunkte für den Proxy-Modus, maximal 128 |
| `--hybrid` | 0 | Mit 1 und gesetzten Relays beide Downloadwege nutzen |
| `--trace` | 0 | Mit 1 separate CPU-Profile für Renderer und Hauptprozess aufnehmen |
| `--mask` | aus | Optionale Windows-CPU-Maske für Electron und die Hintergrundlast. Mindestens eine erlaubte CPU bleibt für den lokalen HTTP-Server frei. |
| `--rate` | 150 | Nur mit `--mask`. MB/s pro Entpack-Thread, maximal 300. Mit 0 entfallen Entpacken und Bildkompression. |

### Begrenzte CPU-Leistung

Die Maske vor dem Lauf anhand der lokalen Topologie wählen. Das Beispiel setzt vier vollständige SMT-Kernpaare auf den logischen CPUs 8 bis 15 voraus. Der Treiber prüft die geerbte Maske von Electron, Renderer und Hintergrundprozess. Der Test verändert ausschließlich die Affinität des eigenen Testprozesses, die von den gestarteten Kindern geerbt wird. Vor der Messung wechselt der Treiber mit dem HTTP-Server auf die übrigen erlaubten CPUs.

```powershell
node tests/performance/run.cjs --tag=acht-threads --mask=65280 --rate=0 --cycles=1 --relays=64 --upMB=300 --downMB=700 --downSize=1024
node tests/performance/run.cjs --tag=mit-last --mask=65280 --rate=150 --cycles=1 --relays=64 --upMB=300 --downMB=700 --downSize=1024
node tests/performance/report.cjs .artifacts/perf/mit-last.json
```

Zwei Threads entpacken synthetische Daten und schreiben sie in je eine 32-MiB-Ringdatei im isolierten Testprofil. Ein dritter komprimiert synthetische Bilder mit 1.440 × 910 Pixeln und einem Ziel von 30 Bildern pro Sekunde. Das bildet konkurrierende CPU- und Schreiblast näherungsweise ab. Es werden weder eine Remotedesktop-Sitzung noch ein Downloader gestartet.

Der Bericht zeigt unter `capacity` die gemessene Entpackrate und Bildrate, die CPU-Anteile des Hauptthreads, der MEGA-Worker im Proxy-Modus und der Hintergrundlast. 100 % entsprechen einem voll belegten logischen Prozessor. Die Worker-Zeit pro GB bezieht sich auf empfangene Download-Bytes. Die CPU-Zeit des gesamten Hauptprozesses einschließlich Worker bezieht sich auf die Summe aus Upload- und Download-Bytes am lokalen Testserver. Bei aktivem `--trace=1` werden im Proxy-Modus zusätzlich einzelne Worker-Profile gespeichert. Für den Leistungsvergleich ohne Profiler dieselben Optionen in umgekehrter Reihenfolge wiederholen.

Für das zweite Lastprofil mit 64 lokalen Endpunkten denselben Test mit `--relays=64 --upMB=300 --downMB=300 --downSize=512` ausführen. Die Endpunkte beantworten die Testanfragen direkt auf 127.0.0.1. Die Anwendung verwendet dabei die normale Verbindungsverwaltung und den Stream-Code. Öffentliche Proxylisten sind deaktiviert. Mit `--hybrid=1` werden zusätzlich direkte Streams gestartet. Bei abgeschlossenen Downloads prüft das Skript die übertragenen Bytes der verwendeten Wege.

Die Auslastung und den freien Platz vor längeren oder größeren Läufen prüfen. Für Profile und künstliche Latenz eigene Messreihen verwenden. Die CPU-Profilierung beeinflusst Laufzeit und Durchsatz.

## Messwerte

- `scroll` zählt ausgegebene Offscreen-Bilder während der Mausradbewegungen. Das Minimum stammt aus gleitenden Einsekundenfenstern mit 20 ms Schrittweite. `rafScroll` misst den Takt des Renderers. `frames` umfasst alle Animationsframes während des aktiven Lastabschnitts. Framezeiten werden vor dem Grenzwertvergleich auf Mikrosekunden gerundet.
- `latency` beginnt beim Senden der Eingabe im Hauptprozess. Nach Empfang und Prüfung des Zielzustands markiert der Renderer die nächste Darstellung mit einer kleinen Farbfläche. Erst das passende Electron-Bild in der erwarteten Fenstergröße beendet die Messung. `pauseMs` misst zusätzlich bis zur bestätigten Pause.
- `blanks` zählt Bilder, in denen mindestens ein Drittel des vertikalen Prüfstreifens in der Dateinamenspalte keine lesbaren Pixel enthält. `jump` misst nach dem Scrollen eine unangeforderte Änderung der Scrollposition. `shift` enthält die größte Positionsänderung sichtbarer Quellen pro Layout-Shift ohne kürzliche Eingabe. `allShift` enthält auch benutzergesteuerte Bewegungen. `layoutScore` summiert die Werte ohne kürzliche Eingabe.
- `loop` und `loop10` nutzen 1 bzw. 10 ms Auflösung. Der Bericht kombiniert Mittelwerte, den Median der p99-Werte der Läufe und das größte Maximum. `mainLong` erfasst mindestens 100 ms Verzug einer 100-ms-Uhr. `over50` erfasst zusätzlich mehr als 50 ms Verzug einer 10-ms-Uhr. Die Pause wird getrennt erfasst.
- Speicher wird in MiB angegeben. CPU-Zeit in Sekunden und CPU-Anteile in Prozent beziehen sich auf einen logischen Kern. `gc` enthält die vom Hauptprozess gemeldeten GC-Ereignisse. `ops` listet Wall-Time, synchronen Anteil und Dateisystemmessungen in ms. Die Perzentile der Einzeldaten verwenden den nächsten Rang nach oben.
- `up` und `down` basieren auf den gezählten Bytes am lokalen HTTP-Server. `submitted` und `decrypted` bilden den Fortschritt im Client ab. Reales WAN, TLS und externe Hosterlimits werden hier nicht gemessen. Der Test zeigt, ob die vorgegebene Last gehalten wird. Für CPU und I/O zählen nur die angegebenen Anwendungsprozesse und gemessenen Dateipfade.
