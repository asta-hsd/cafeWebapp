# Café-Webapp

Zeigt SumUp-Verkäufe als Bestellungen an. Keine Abhängigkeiten, nur Node >= 20.6.

```
cp .env.example .env   # SumUp-Key + Merchant-Code eintragen
npm start
```

- Es werden nur Artikel übernommen, die in SumUp die Kategorie `CafeSystem` haben (anpassbar per `ITEM_CATEGORY` in `.env`, Groß-/Kleinschreibung egal). Verkäufe ohne Artikel dieser Kategorie werden ignoriert; bei gemischten Verkäufen landen nur die passenden Artikel in der Bestellung. Abgefragt werden per `POST /sales/search` nur abgeschlossene Verkäufe aus dem Kanal `POS` (anpassbar per `SALES_CHANNELS`, z. B. `POS,SOLO`). Zusätzlich müssen die Artikel namentlich in `artikel.json` (Pfad per `ITEMS_FILE` änderbar) stehen: eine JSON-Liste wie `["Cappuccino", "Espresso"]`, Groß-/Kleinschreibung egal. Die Datei wird bei Änderung automatisch neu eingelesen; fehlt sie, gilt nur der Kategorie-Filter. Artikel mit der Kategorie, aber ohne Eintrag in der Liste, werden einmalig im Log gemeldet (hilft bei Tippfehlern). Mit `DEBUG_SALES=1` wird die Item-Struktur der SumUp-Verkäufe geloggt.
- `/bestellungen` – offene Bestellungen, Artikel abhaken
- `/pickup` – 2. Display: links Zubereitung, rechts Abholung (Klick = abgeholt)
- `/next` – 3. Screen: zeigt den Namen, den die nächste Bestellung bekommt (wechselt, sobald eine Bestellung eingeht). Unten rechts das Zahnrad: Einstellungen (z. B. alle offenen Bestellungen löschen, mit Sicherheitsabfrage; Abholzeit einstellen, also wie lange eine fertige Bestellung rechts auf `/pickup` steht, 30 s bis 30 min in 30-s-Schritten, wird in `data/state.json` gespeichert, Startwert per `MAX_PICKUP_TIME` in `.env`, Standard 180 s)
- Abholscreen per Knopfdruck: In den Einstellungen (Zahnrad auf `/next`) öffnet „Abholscreen öffnen“ auf dem Server-PC Firefox im Kiosk-Modus (Vollbild) mit `/pickup` auf dem externen Monitor; „Abholscreen schließen“ beendet ihn wieder. Dafür läuft ein eigenes Firefox-Profil in `data/firefox-pickup` (der normale Firefox bleibt unberührt). Optional in `.env`: `FIREFOX_PATH` (Standard unter Windows `C:\Program Files\Mozilla Firefox\firefox.exe`) und `PICKUP_MONITOR` (Nummer des Monitors für `--kiosk-monitor`, Standard `1`; falls der Screen auf dem falschen Monitor landet: `0`, `1`, `2` ausprobieren). Braucht ein aktuelles Firefox, `firefox --help` muss `--kiosk-monitor` auflisten.
- `names.json` – Liste möglicher Abholnamen (es wird immer ein gerade freier Name vergeben)
- `ENABLE_TEST=1` -> `curl -X POST localhost:3000/api/test -H 'content-type: application/json' -d '{"items":["Cappuccino","Muffin"]}'`
