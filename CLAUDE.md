# helm-versions

Kleine Web-App, die die aktuelle Version von Helm Charts aus HTTP-Repos und OCI-Registries abfragt und als Tabelle anzeigt.

## Stack

- Node.js >= 24 (Docker-Image: Node 26 LTS), ES-Module (`"type": "module"`)
- Backend: Express (`server.js`), Abhängigkeiten nur `express`, `js-yaml`, `semver`
- Frontend: eine Seite aus `public/index.html`, `public/style.css` und `public/app.js`, Alpine.js 3 per CDN
- Kein Build-Schritt, kein TypeScript – bitte so beibehalten. Einzige Ausnahme: `npm run build:sea` (esbuild als einzige devDependency) baut für Releases ein Single Executable (Node SEA, Linux x64); Entwicklung und Docker nutzen `server.js` direkt

## Struktur

- `server.js` – API und Auslieferung der statischen Dateien aus `public/`
- `auth.js` – optionale Authentifizierung (Basic Auth und/oder OIDC), wird in `server.js` vor den statischen Dateien eingehängt; im Dockerfile mitkopieren
- `public/index.html` – Markup (Tabelle, Dialoge für Anlegen/Bearbeiten/Löschen und Versionen) und das Theme-Snippet im `<head>` (muss inline bleiben, verhindert Aufblitzen des falschen Themes)
- `public/style.css` – komplettes CSS; Stil angelehnt an cloudinit-nocloud-configurator, reines CSS ohne Framework, Light/Dark über `data-theme`
- `public/login.html` – Login-Seite, nur bei aktiver Authentifizierung erreichbar
- `public/app.js` – `api()` und der Alpine-Zustand `charts()`; wird ohne `defer` vor Alpine geladen, damit `charts()` existiert, wenn Alpine startet
- `sources.json` – Liste der abzufragenden Charts (wird über die API gepflegt); Nutzerdaten, steht in `.gitignore` und ist weder im Docker-Image noch im Executable; Pfad über `--sources`/`SOURCES_FILE` änderbar; fehlt die Datei, startet die App mit `[]` und legt Datei samt Ordner an
- `Dockerfile` – node:26-alpine, läuft als `node`, Daten in `/data/sources.json` (Volume)
- `README.md` – Doku für Nutzer (Englisch)
- `scripts/build-sea.mjs` – bündelt `server.js` mit esbuild zu `dist/server.mjs` (ESM, `require`-Shim im Banner), bettet `public/*` als SEA-Assets ein, baut mit `node --build-sea`
- `.github/workflows/release.yml` – bei Tag `v*`: Version gegen `package.json` prüfen, bauen, Smoke-Test, Release mit `helm-versions-linux-x64.tar.gz` + `.sha256` (Name ohne Version, damit `releases/latest/download/…` funktioniert); manuell gestartet nur Build + Artifact
- `.github/workflows/docker.yml` – bei Tag `v*`: Version prüfen, Image laden und Smoke-Test (leere Liste, `--version`), dann nur linux/amd64 nach `ghcr.io/alirionx/helmchart-versions:<version>` und `:latest` pushen; manuell gestartet nur Build + Test, kein Push
- Im SEA-Modus (`isSea()`) liefert `server.js` das Frontend aus den Assets statt per `express.static`; Standard für die Chart-Liste ist dann `./sources.json` im Arbeitsverzeichnis

## Befehle

- `npm install` – Abhängigkeiten installieren
- `npm start` – Server starten (Port über `PORT`, Standard 3000)
- `npm run dev` – Start mit `node --watch`
- `npm run build:sea` – Single Executable nach `dist/helm-versions` (braucht Node 26, baut für die eigene Plattform)
- Optionen: `-p/--port`, `-s/--sources`, `-h/--help`, `-v/--version` (vor Umgebungsvariablen)
- `docker build -t helm-versions .` / `docker run -p 3000:3000 -v helm-versions-data:/data helm-versions`

## Funktionsweise

- `GET /api/charts` liefert `{ checkedAt, charts: [...] }`; `?refresh=1` umgeht den Cache (10 Minuten, im Speicher, pro Chart)
- `POST /api/charts` legt an, `PUT /api/charts/:id` ändert, `DELETE /api/charts/:id` löscht; Body `{ name, source, chart?, group? }`, bei ungültigen Daten 422 mit `{ error, fields: { feld: meldung } }`
- `POST /api/charts/:id/refresh` fragt einen einzelnen Chart neu ab
- `GET /api/charts/:id/versions?limit=10&prereleases=0|1&refresh=0|1` liefert den Eintrag plus `total` und `versions: [{ version, appVersion, created, prerelease }]`, nach Semver absteigend sortiert; nutzt dieselbe gecachte Abfrage wie die Tabelle (Limit 1–100)
- Jeder Eintrag: `id`, `name`, `type` (`http`/`oci`), `source`, `chart`, `group`, `version`, `appVersion`, `created`, `error`, `checkedAt`
- `sources.json` wird beim Start einmal gelesen und bei jeder Änderung atomar (Temp-Datei + rename) zurückgeschrieben; Einträge ohne `id` bekommen beim Start eine
- HTTP-Repos: `<source>/index.yaml` laden, `entries[chart]` auswerten
- OCI: `GET https://<registry>/v2/<repo>/tags/list`; bei 401 anonymes Bearer-Token über den `WWW-Authenticate`-Header holen; Paginierung über den `Link`-Header
- Versionsauswahl: neueste gültige Semver-Version, Pre-Releases nur, wenn keine stabile existiert
- Fehler einer Quelle landen im Feld `error` des Eintrags, die anderen Quellen laufen weiter

## Format von sources.json

```json
[
  { "id": "…", "name": "cert-manager", "source": "https://charts.jetstack.io", "chart": "cert-manager" },
  { "id": "…", "name": "podinfo", "source": "oci://ghcr.io/stefanprodan/charts/podinfo" }
]
```

HTTP-Quellen brauchen `chart`, OCI-Quellen nicht (der Chart ist Teil der Adresse).
`group` ist optional (Freitext, max. 40 Zeichen) und wird nur gespeichert, wenn gesetzt. Es gibt keine eigene Gruppenverwaltung: Die Sidebar leitet die Gruppen aus den Charts ab, eine Gruppe existiert, solange ein Chart sie nutzt. Genau eine Gruppe pro Chart, keine Verschachtelung.

## Authentifizierung

- Standardmäßig aus. Basic Auth über `AUTH_USER` + `AUTH_PASSWORD` (nur beide zusammen), OIDC über `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_REDIRECT_URL` (Pflicht), `OIDC_CLIENT_SECRET`, `OIDC_SCOPES`, `SESSION_SECRET` (optional); unvollständige Konfiguration bricht den Start ab
- Beide können gleichzeitig aktiv sein. Browser landen auf `public/login.html` (Passwort-Formular und/oder „Sign in with SSO“, je nach `GET /auth/options`); ist nur OIDC aktiv, geht es direkt zum IdP. Beide Wege erzeugen dieselbe Session. Skripte schicken stattdessen einen Basic-Header (`curl -u`)
- Die API sendet bei 401 nie `WWW-Authenticate: Basic` (sonst Passwort-Popup im Browser); ohne Login erreichbar sind nur `/login.html`, `/style.css` und `/auth/*`
- `login.html` nutzt reines JS ohne Alpine; Fehlermeldungen kommen als feste Codes (`?error=password|oidc`), nie als Text aus der URL
- Bewusst keine Rollen/Berechtigungen: wer authentifiziert ist, darf alles
- OIDC ohne Bibliothek: Authorization Code Flow mit PKCE, Nonce und State; ID-Token-Signatur über JWKS mit `node:crypto` geprüft; Discovery und JWKS werden beim ersten Login geladen (App startet auch, wenn der IdP nicht erreichbar ist)
- Session: signiertes (HMAC, nicht verschlüsseltes) Cookie `hv_session` mit `{ user, method, exp }` (`method`: `password`/`oidc`), 12 Stunden, HttpOnly, SameSite=Lax, Secure bei https-Redirect-URL bzw. ohne OIDC bei HTTPS/`X-Forwarded-Proto: https`; ohne `SESSION_SECRET` zufälliges Secret pro Start; fehlgeschlagener Passwort-Login wartet 1 s
- Routen: `GET /auth/options`, `POST /auth/password` (Formular), `GET /auth/login?returnTo=` (OIDC), Callback unter dem Pfad von `OIDC_REDIRECT_URL`, `POST /auth/logout` (bei OIDC-Session auch IdP-Logout, falls `end_session_endpoint` existiert), `GET /api/me` → `{ user, method }` (`password`, `oidc`, `basic` oder `null`)
- Frontend: `api()` lädt bei 401 die Seite neu (führt zum Login); Benutzer und „Sign out“ unten in der Sidebar

## Bekannte Einschränkungen / mögliche nächste Schritte

- Bei OCI fehlen `appVersion` und `created` (stehen erst im Manifest bzw. in der Chart.yaml-Config)
- Keine Authentifizierung für private Registries oder Repos
- Noch ungetestet gegen die echten Quellen

## Konventionen

- Code-Kommentare, Fehlermeldungen und UI-Texte auf Englisch (App ist English only)
- Keine neuen Abhängigkeiten ohne Rückfrage
- Ausgaben im Frontend über `x-text`, nicht `x-html` (Daten stammen aus externen Quellen)
