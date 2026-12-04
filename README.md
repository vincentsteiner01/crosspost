# Crosspost – live schalten und Konten verbinden

Die App besteht aus zwei Teilen:

| Teil | Wo er läuft | Wofür |
|---|---|---|
| **Website** (dieser Ordner) | GitHub Pages (kostenlos) | Alles, was du siehst und bedienst |
| **Server** (`server/`) | Cloudflare Workers (kostenloser Tarif reicht zum Start) | Hält die geheimen App-Schlüssel, meldet Personen mit Google an, tauscht Anmelde-Codes, lädt Videos zu Facebook, Instagram und TikTok |

Warum ein Server? Facebook, Instagram und TikTok geben ein „App Secret“ aus. Das darf **nie** auf einer öffentlichen Website liegen. YouTube und Snapchat funktionieren auch ohne Server.

---

## 1. Website auf GitHub bringen

1. Auf github.com ein neues Repository anlegen (z. B. `crosspost`).
2. Den **Inhalt dieses Ordners** (`app/`) hochladen – nicht den Ordner `node_modules` und nicht `dist`.
   Am einfachsten mit GitHub Desktop: „Add existing repository“ → diesen Ordner wählen → „Publish repository“.
3. Im Repository: **Settings → Pages → Source: „GitHub Actions“**.
4. Jeder Push auf `main` baut die Seite neu. Nach 1–2 Minuten ist sie unter
   `https://DEIN-NAME.github.io/crosspost/` erreichbar (Tab „Actions“ zeigt den Fortschritt).

Die **Redirect-URI** für alle Plattformen ist dann:

```
https://DEIN-NAME.github.io/crosspost/oauth/callback/
```

(Die App zeigt sie dir auch unter *Settings → Integrations* zum Kopieren an.)

## 2. Server einrichten (Cloudflare)

1. Kostenloses Konto auf cloudflare.com anlegen, dann im Terminal im Ordner `server/`:
   ```
   npx wrangler login
   npx wrangler r2 bucket create crosspost-media
   ```
2. In `server/wrangler.toml` bei `ALLOWED_ORIGIN` deine GitHub-Adresse eintragen (`https://DEIN-NAME.github.io`).
3. Geheimnisse eintragen (jeweils fragt das Terminal nach dem Wert):
   ```
   npx wrangler secret put FACEBOOK_APP_ID
   npx wrangler secret put FACEBOOK_APP_SECRET
   npx wrangler secret put TIKTOK_CLIENT_KEY
   npx wrangler secret put TIKTOK_CLIENT_SECRET
   npx wrangler secret put SNAPCHAT_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_ID
   npx wrangler secret put GOOGLE_CLIENT_SECRET
   ```
4. Datenbank für die Workflows anlegen und den Schlüssel, der die gespeicherten Anmeldungen verschlüsselt:
   ```
   npx wrangler d1 create crosspost          # die ausgegebene database_id in wrangler.toml eintragen
   npx wrangler d1 migrations apply crosspost --remote
   openssl rand -base64 32 | npx wrangler secret put TOKEN_KEY
   ```
   In `wrangler.toml` bei `PUBLIC_URL` die Server-Adresse eintragen (siehe Schritt 5).
5. `npx wrangler deploy` – die angezeigte Adresse (z. B. `https://crosspost-api.DEIN-NAME.workers.dev`) ist deine **Server-Adresse**.
6. Lebenszyklus-Regeln im R2-Bucket, damit Videos nicht liegen bleiben (Präfix → Tage):
   ```
   npx wrangler r2 bucket lifecycle add crosspost-media tmp-after-1-day tmp/ --expire-days 1
   npx wrangler r2 bucket lifecycle add crosspost-media wf-after-2-days wf/ --expire-days 2
   npx wrangler r2 bucket lifecycle add crosspost-media sched-after-60-days sched/ --expire-days 60
   ```
   `tmp/` = sofort veröffentlicht, `wf/` = Kopien für Workflows, `sched/` = geplante Posts. Sobald alle Ziele ein Video haben, löscht der Server die Kopie selbst.

### Workflows auf dem Server
Workflows mit einer **Instagram-Quelle** laufen auf dem Server (`server/workflows.js`), auch wenn die Seite zu ist:
- Alle 5 Minuten (Cron in `wrangler.toml`) schaut der Server nach neuen Reels/Videos, die nach dem Einschalten des Workflows gepostet wurden.
- Jedes neue Video wird einmal nach R2 kopiert und dann an jedes Ziel geschickt: YouTube (Upload), TikTok und Instagram (holen es von `PUBLIC_URL/media/…`), Facebook-Seite.
- „Run now“ nimmt das neueste noch nicht verarbeitete Video, auch ein älteres – gut zum Testen.
- Die Seite übergibt Workflow und die nötigen Anmeldungen (`PUT /api/sync`); der Server speichert sie mit `TOKEN_KEY` verschlüsselt und erneuert abgelaufene Zugänge selbst.
- Anmeldung: siehe „Anmeldung und Einladungen“. Alles außer `GET /media/…` braucht eine Crosspost-Sitzung.

### Anmeldung und Einladungen (mehrere Personen)
Crosspost lässt sich weitergeben, ohne dass sich Konten oder Uploads vermischen (`server/users.js`, Migration `0005_login.sql`):
- **Anmelden mit Google** (OpenID Connect, Scope `openid email profile`, Code-Flow mit PKCE über denselben OAuth-Client wie YouTube). Der Server tauscht den Code (`POST /api/login`) und prüft das ID-Token (Aussteller, Client-ID, Ablauf, bestätigte E-Mail). Diese Bereiche sind nicht „sensibel“ – Google zeigt dafür keine Warnung.
- **Nur mit Einladung:** Der Besitzer erstellt unter *Einstellungen → Personen & Einladungen* Links (`#/join?invite=…`, 14 Tage gültig, einmal nutzbar; gespeichert wird nur der SHA-256). Ohne Einladung kommt nur rein, wer schon ein Konto hat.
- **Getrennte Bereiche:** Jede Person hat eigene verbundene Konten, Workflows, Posts, Statistiken und Eingang. Hochgeladene Dateien liegen unter `sched|tmp|inbox/<Personen-ID>/…`; ein geplanter Post nimmt nur Dateien seiner Person. Zwei Personen können sogar dasselbe Instagram-Konto verbinden, ohne sich zu stören.
- **Besitzer:** Wer Crosspost schon vor der Anmeldung genutzt hat, ist Besitzer. Sein bisheriger Bereich wird beim ersten Google-Login in einem Browser übernommen, der eine Sitzung von vor der Umstellung hat (Migration 0005 markiert sie als `legacy`; z. B. der Mac, auf dem Crosspost bisher lief) – danach gehört er fest zu diesem Google-Konto. Besitzerrechte gibt es erst nach dieser Google-Anmeldung. Der Besitzer sieht Namen und Zahlen aller Personen (nie ihre Konten oder Videos), kann sperren/entsperren und Einladungen zurückziehen. Gesperrte Personen werden überall abgemeldet; ihre Workflows, Posts und Statistiken pausieren.
- **Konto löschen:** Eingeladene können ihr Crosspost-Konto selbst löschen – alle Zeilen in D1 und ihre Dateien in R2 verschwinden.
- **Testbetrieb der Plattformen:** Solange die Apps nicht geprüft sind, muss der Besitzer jede Person zusätzlich bei Meta (App-Rolle Tester) und bei TikTok (Sandbox → Zielnutzer) eintragen. YouTube zeigt „App nicht überprüft“ (Google begrenzt nicht geprüfte Apps mit sensiblen Bereichen auf 100 Personen).

### Mehrere Geräte und Teilen vom iPhone
- Verbundene Konten und Workflows liegen auf dem Server; jedes Gerät holt sie sich (`GET /api/state`) und schickt nur, was es hat (`PUT /api/sync` ergänzt und ändert, entfernt nur ausdrücklich Entferntes).
- **Eingang:** Ein iPhone-Kurzbefehl („An Crosspost senden“, Einrichtung unter Einstellungen) schickt das geteilte Video an `POST /api/inbox` und öffnet Crosspost mit dem Video in einem neuen Post (ist der Browser noch nicht angemeldet, zuerst die Google-Anmeldung). Der Schlüssel des Kurzbefehls darf nur Videos in den Eingang schicken, sonst nichts. Dateien liegen unter `inbox/<Personen-ID>/` (Lebenszyklus 30 Tage):
  ```
  npx wrangler r2 bucket lifecycle add crosspost-media inbox-after-30-days inbox/ --expire-days 30
  ```
- Mit Server geht jeder echte Post mit Video über den Server – auch „Publish now“. Uploads bis 100 MB (Grenze von Cloudflare im kostenlosen Plan).

### Geplante Posts und ältere Instagram-Videos
- **Planen:** Ein Post mit Video und „Schedule“ an echt verbundene Konten geht über den Server (`POST /api/posts`): Die Datei liegt bis zum Termin unter `sched/`, der Cron veröffentlicht pünktlich – auch wenn die Seite zu ist.
- **Instagram-Videos nachträglich crossposten:** „Use a video already on Instagram“ im Erstellen-Bereich listet die Videos des Kontos (`GET /api/instagram/media`). Instagram gibt Videos mit lizenzierter Musik nicht zum Download frei; für die die Originaldatei hochladen.
- **Test-Reels (Trial Reels):** Option im Instagram-Block; Instagram zeigt das Reel zuerst Nicht-Followern (`trial_params`, `MANUAL` oder `SS_PERFORMANCE`).
- **TikTok:** „Als Entwurf in die TikTok-App“ (Inbox, Scope `video.upload`) oder „Direkt posten“. Workflows nutzen `TIKTOK_DEFAULT_MODE` (Standard `inbox`). Direktes Posten ist bis zu TikToks Audit nur privat und nur auf privaten Konten möglich.

### Statistiken
Unter „Statistiken“ stehen Aufrufe, Likes, Kommentare, Geteilt, Gespeichert und Reichweite je Video nebeneinander, Plattform für Plattform (`server/stats.js`, Migration `0004_stats.sql`):
- Ein zweiter Cron (stündlich um :17, `STATS_CRON` in `worker.js`) liest die Zahlen 1 Std., 6 Std., 1 Tag, 3, 7 und 30 Tage nach dem Posten, danach wöchentlich bis zum 90. Tag. „Aktualisieren“ liest sofort (`POST /api/stats/refresh`, je Video höchstens alle 10 Minuten). Jede Messung bleibt gespeichert, so lassen sich Videos „nach 24 Std.“ oder „nach 7 Tagen“ vergleichen.
- Die Zahlen werden nie zusammengerechnet: Jede Plattform zählt Aufrufe anders, und YouTube erlaubt keine daraus berechneten Summen.
- **YouTube:** Aufrufe, Likes, Kommentare – mit der Berechtigung `youtube.readonly`, die beim Verbinden schon abgefragt wird.
- **Instagram:** Likes und Kommentare immer; Aufrufe, Geteilt und Gespeichert aus den Zählern des Videos (oder seinen Insights); die Reichweite über `instagram_manage_insights` (in der Meta-Login-Konfiguration `config_id` eingetragen; Instagram-Konten, die vorher verbunden wurden, einmal neu verbinden). Bei Workflows und nachträglichen Crossposts erscheint auch das Original auf Instagram. Gelesen wird über Metas Batch-Schnittstelle: bis zu 50 Videos in einer Anfrage, jedes mit eigener Antwort.
- **TikTok:** nutzt den Scope `video.list` (im TikTok-Entwicklerportal freigeschaltet und in `src/lib/oauth.ts` angefragt; TikTok-Konten, die vorher verbunden wurden, einmal neu verbinden). Neue Scopes immer zuerst im Portal freischalten, dann im Code anfragen – sonst schlägt das Verbinden fehl. Entwürfe bekommen ihre Video-ID erst, wenn sie in der App öffentlich gepostet und von TikTok geprüft sind; der Server fragt alle 3 Stunden nach (30 Tage lang). Sonst lässt sich das Video unter „Entwurf zuordnen“ von Hand auswählen.
- **Facebook:** Likes und Kommentare.
- Reihenfolge beim Ausrollen: **zuerst** die Datenbank, **dann** den Worker (die neuen Spalten stören den alten Code nicht; umgekehrt fehlen sie dem neuen):
  ```
  npx wrangler d1 migrations apply crosspost --remote
  npx wrangler deploy
  ```
  Statistiken sind ein Zusatz: Klappt dort etwas nicht, wird trotzdem veröffentlicht.

## 3. Entwickler-Apps bei den Plattformen anlegen

Überall gilt: als Redirect-/Callback-URL genau die Adresse aus Schritt 1 eintragen.

### Instagram (Unified Login)
Instagram läuft über **eine** Meta-App, dieselbe wie Facebook. Ein eigenes „Instagram Login“ bietet Meta neuen Apps nicht mehr an.
- developers.facebook.com → **App erstellen** → Anwendungsfall „Messaging und Content auf Instagram verwalten“, Business-Portfolio verknüpfen.
- **Facebook Login for Business → Konfigurationen** → Konfiguration „Instagram API (Unified Login)“ anlegen. Tokentyp: Systemnutzer-Token (läuft nicht ab).
  Berechtigungen: `instagram_basic`, `instagram_content_publish` (Meta verlangt zusätzlich `instagram_manage_messages`).
- Die **Konfigurations-ID** (`config_id`) ist öffentlich: in der App unter *Settings → Integrations* („Instagram configuration ID“) oder als GitHub-Variable `VITE_META_CONFIG_ID`.
- Redirect-URI eintragen unter *Facebook Login for Business → Gültige OAuth-Redirect-URIs*.
- Beim Verbinden wählt man das Instagram-Konto direkt aus. Der Server holt es über `/me/assigned_instagram_accounts`, eine Facebook-Seite ist **nicht** nötig. Alle Aufrufe gehen an `graph.facebook.com`.
- Voraussetzung: Instagram-**Business- oder Creator-Konto** (professionelles Konto).

### Facebook (Seiten)
- Braucht in derselben Meta-App den zusätzlichen Anwendungsfall „Alles auf deiner Seite verwalten“.
- Berechtigungen: `pages_show_list`, `pages_read_engagement`, `pages_manage_posts`. Voraussetzung: eine **Seite**, die du verwaltest.

### Für Facebook und Instagram gilt
- Solange die App im Entwicklungsmodus ist, funktioniert sie nur für Personen, die du als Tester/Admin einträgst. Für alle anderen braucht es die **App-Prüfung (App Review)** und eine Unternehmensverifizierung. Die Datenschutzseite der App (`/privacy/`) erklärt das Löschen der Daten – diese Adresse wird bei der Prüfung verlangt.

### TikTok
- developers.tiktok.com → **App erstellen** → Produkte **Login Kit** und **Content Posting API** (mit „Direct Post“).
- Scopes: `user.info.basic`, `video.publish`. Redirect-URI eintragen.
- Videos holt TikTok von deinem Server ab („PULL_FROM_URL“). Dafür die Server-Adresse unter „URL properties“ verifizieren: TikTok gibt eine Datei vor – Name und Inhalt in `wrangler.toml` bei `TIKTOK_VERIFICATION_FILENAME` / `TIKTOK_VERIFICATION_CONTENT` eintragen und neu deployen.
- **Wichtig:** Bis TikTok die App geprüft hat (Audit), sind alle Posts nur privat sichtbar (`SELF_ONLY`). Nach dem Audit `TIKTOK_PRIVACY` z. B. auf `PUBLIC_TO_EVERYONE` setzen.

### YouTube

**Was du brauchst:** ein Google-Konto mit deinem YouTube-Kanal und etwa 15 Minuten.

1. console.cloud.google.com → oben „Projekt auswählen“ → **Neues Projekt** (z. B. „Crosspost“).
2. **APIs & Dienste → Bibliothek** → „YouTube Data API v3“ suchen → **Aktivieren**.
3. **APIs & Dienste → OAuth-Zustimmungsbildschirm** (heißt inzwischen auch „Google Auth Platform“):
   - Nutzertyp **Extern**, App-Name „Crosspost“, deine E-Mail als Support- und Entwickler-Kontakt.
   - Unter **Datenzugriff/Bereiche** hinzufügen: `.../auth/youtube.upload` und `.../auth/youtube.readonly`.
   - Unter **Zielgruppe/Testnutzer** deine eigene Google-Adresse eintragen. Solange die App im Testmodus ist, können sich nur Testnutzer anmelden (bis 100 Personen).
4. **APIs & Dienste → Anmeldedaten → Anmeldedaten erstellen → OAuth-Client-ID**, Typ **Webanwendung**:
   - Autorisierte JavaScript-Quellen: `https://DEIN-NAME.github.io`
   - Autorisierte Weiterleitungs-URIs: die Redirect-URI aus Schritt 1 (endet auf `/oauth/callback/`)
5. Google zeigt **Client-ID** und **Clientschlüssel (Client Secret)** an.
   - Die **Client-ID** in der App unter *Settings → Integrations* („Google OAuth Client ID“) oder als GitHub-Variable `VITE_GOOGLE_CLIENT_ID` eintragen.
   - Den **Clientschlüssel** nur in den Server: `npx wrangler secret put GOOGLE_CLIENT_ID` und `npx wrangler secret put GOOGLE_CLIENT_SECRET`.

**Mit oder ohne Server:**
- *Ohne Server* (nur Client-ID): Verbinden und Hochladen funktionieren sofort. Google gibt dann aber nur **1 Stunde** Zugang – danach in der App auf „Reconnect“ klicken.
- *Mit Server* (Client-ID + Secret auf Cloudflare): Der Zugang bleibt **dauerhaft**, geplante Uploads klappen auch Tage später.

**Was die App bei YouTube kann:**
- Video direkt vom Browser zu YouTube hochladen (mit Fortschrittsanzeige), Titel = Titelfeld (max. 100 Zeichen), Beschreibung = Bildunterschrift.
- Sichtbarkeit (öffentlich/nicht gelistet/privat), Kategorie, Tags, „Für Kinder gemacht“, „Als Short“ (#Shorts im Titel).
- **Geplante Beiträge**: Die App lädt das Video sofort hoch und YouTube veröffentlicht es selbst zur geplanten Zeit – auch wenn die App dann geschlossen ist.

**Grenzen laut YouTube-Dokumentation (Stand: November 2026):** bis zu 100 Uploads pro Tag über die API (eigenes Kontingent „Video Uploads“). Für mehr kann man bei Google ein höheres Kontingent beantragen. Damit andere Personen als die Testnutzer die App nutzen können, muss Google die App prüfen (Verifizierung des OAuth-Zustimmungsbildschirms, weil `youtube.upload` eine geschützte Berechtigung ist).

### Snapchat
- developers.snap.com → **App erstellen** → Login Kit, „Public OAuth Client ID“ verwenden, Redirect-URI eintragen.
- Snapchat erlaubt normalen Apps **kein automatisches Posten** – das Konto lässt sich verbinden, Beiträge dorthin bleiben manuell (die App zeigt das beim Veröffentlichen an).

## 4. App-IDs eintragen

Zwei Möglichkeiten:
- **In der App (nur Besitzer):** *Einstellungen → Integrationen* – Server-Adresse und die öffentlichen IDs (App-ID, Client Key, Client ID) eintragen. Gilt für diesen Browser.
- **Fest in der Website:** im GitHub-Repository *Settings → Secrets and variables → Actions → Variables* anlegen:
  `VITE_SERVER_URL`, `VITE_FACEBOOK_APP_ID`, `VITE_META_CONFIG_ID`, `VITE_TIKTOK_CLIENT_KEY`, `VITE_GOOGLE_CLIENT_ID`, `VITE_SNAPCHAT_CLIENT_ID`.
  Danach im Tab „Actions“ den Workflow erneut starten.

Die **Secrets** (App Secret, Client Secret) gehören nur in den Server – nie in GitHub-Variablen oder in die App.

## Was du wissen solltest

- Verbundene Konten mit dem Hinweis **Live** posten wirklich, **Demo**-Konten werden nur simuliert.
- Geplante Beiträge werden veröffentlicht, solange die App in einem Browser-Tab offen ist. Ausnahme YouTube: Dort wird das Video sofort hochgeladen und YouTube veröffentlicht es selbst zur geplanten Zeit. Für Veröffentlichen „im Hintergrund“ müsste der Server die Planung übernehmen (nächster Ausbauschritt).
- Jede Person meldet sich mit Google an und sieht nur ihre eigenen Konten, Workflows und Videos. Die Plattform-Anmeldungen liegen verschlüsselt auf dem Server; beim Abmelden löscht der Browser seine Kopie.
- Cloudflare Workers nehmen im kostenlosen Tarif Uploads bis 100 MB an.

## Selbst bauen

```
npm install
npm run build        # Ergebnis in dist/
```
