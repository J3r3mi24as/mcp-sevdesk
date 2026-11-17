# mcp-sevdesk

Ein MCP (Model Context Protocol) Server für die sevdesk API. Ermöglicht die Integration von sevdesk-Buchhaltungsfunktionen in Claude und andere MCP-kompatible Anwendungen.

## Features

- **Kontakte**: Erstellen, lesen, aktualisieren und löschen von Kontakten (Kunden, Lieferanten, Partner)
- **Rechnungen**: Auflisten, abrufen, als PDF exportieren, per E-Mail versenden, buchen und stornieren
- **Belege (Voucher)**: Verwalten von Eingangsrechnungen und Ausgaben
- **Bankkonten**: Verwalten von Bankkonten und Transaktionen
- **Artikel**: Verwalten von Produkten und Dienstleistungen

## Installation

```bash
npm install
npm run generate-types
npm run build
```

## Konfiguration

Setze die Umgebungsvariable `SEVDESK_API_TOKEN` mit deinem sevdesk API-Token:

```bash
export SEVDESK_API_TOKEN="dein-32-zeichen-hex-token"
```

Den API-Token findest du in sevdesk unter: Einstellungen → Benutzer → API-Token

## Verwendung

### Als MCP-Server

Füge den Server zu deiner Claude Desktop Konfiguration hinzu (`~/.config/claude/claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "sevdesk": {
      "command": "node",
      "args": ["/pfad/zu/mcp-sevdesk/dist/index.js"],
      "env": {
        "SEVDESK_API_TOKEN": "dein-api-token"
      }
    }
  }
}
```

### Direkt ausführen

```bash
SEVDESK_API_TOKEN="dein-token" npm start
```

## Verfügbare Tools

### Kontakte

| Tool | Beschreibung |
|------|-------------|
| `list_contacts` | Alle Kontakte auflisten |
| `get_contact` | Einzelnen Kontakt abrufen |
| `create_contact` | Neuen Kontakt erstellen |
| `update_contact` | Kontakt aktualisieren |
| `delete_contact` | Kontakt löschen |

### Rechnungen

| Tool | Beschreibung |
|------|-------------|
| `list_invoices` | Alle Rechnungen auflisten |
| `get_invoice` | Einzelne Rechnung abrufen |
| `create_invoice` | Neue Rechnung mit Positionen erstellen |
| `get_invoice_pdf` | Rechnung als PDF abrufen |
| `send_invoice_by_email` | Rechnung per E-Mail versenden |
| `mark_invoice_as_sent` | Rechnung als versendet markieren |
| `book_invoice` | Rechnung als bezahlt buchen |
| `cancel_invoice` | Rechnung stornieren |

### Belege (Voucher)

| Tool | Beschreibung |
|------|-------------|
| `list_vouchers` | Alle Belege auflisten |
| `get_voucher` | Einzelnen Beleg abrufen |
| `book_voucher` | Beleg als bezahlt buchen |
| `get_voucher_positions` | Belegpositionen abrufen |
| `upload_voucher_file` | Belegdatei per Base64 hochladen, mit `voucherId` an einen Entwurf hängen |
| `upload_voucher_file_from_source` | Belegdatei per URL, aus Google Drive oder über einen Upload-Link holen, optional an einen Entwurf hängen |
| `create_voucher_upload_link` | Einmaligen Upload-Link für eine lokale Datei erzeugen (ohne Base64) |

#### Belege ohne Base64 hochladen

`upload_voucher_file_from_source` holt die Datei serverseitig und schickt sie als `multipart/form-data` an `Voucher/Factory/uploadTempFile`. Genau eine Quelle ist anzugeben:

| Quelle | Wann |
|--------|------|
| `url` | Datei liegt im Web. Drive-Freigabelinks werden erkannt. |
| `driveFileId` | Datei liegt in Google Drive (privat nur mit Service Account, siehe unten). |
| `uploadId` | Datei liegt lokal, z. B. in `~/Downloads`. Erst `create_voucher_upload_link` aufrufen, dann auf dem eigenen Rechner den gelieferten Befehl ausführen: `curl --fail-with-body -F "file=@/Users/…/Rechnung.pdf" <uploadUrl>`. Der Link gilt einmal und läuft nach 15 Minuten ab. |

**Ohne `voucherId`** kommt `filename` zurück (sevdesk-Temp-Dateiname für `create_voucher`).
**Mit `voucherId`** wird die Datei per `Voucher/Factory/saveVoucher` an den bestehenden Beleg gehängt. Das geht nur bei Entwürfen (Status 50) ohne vorhandenes Dokument; das wird geprüft, bevor etwas heruntergeladen wird. Danach wird verglichen, ob Positionen und Kernfelder (Summen, Datum, Lieferant, Steuer) unverändert sind; sonst gibt es einen Fehler mit Vorher/Nachher.

**Sicherheit:** Es werden nur echte Belegdateien angenommen (PDF, JPEG, PNG, GIF, TIFF, WebP, XML-E-Rechnung), geprüft an den ersten Bytes der Datei, nicht am Content-Type. URL-Downloads folgen Weiterleitungen nur manuell (max. 5) und prüfen jeden Sprung. Private, Loopback-, Link-Local- und reservierte Adressen werden nach der DNS-Auflösung gesperrt, direkt beim Verbindungsaufbau (kein DNS-Rebinding). Ausnahme: Hosts, die explizit in `SEVDESK_FETCH_ALLOWED_HOSTS` stehen, z. B. ein container-interner Google-MCP-Dienst.

**Google Drive:** Private Dateien brauchen einen Google Service Account (Drive API aktiviert). Die Datei oder ihr Ordner muss mit der Service-Account-Adresse geteilt sein, alternativ Domain-wide Delegation über `GOOGLE_IMPERSONATE_USER`. Ohne Service Account funktionieren nur öffentlich freigegebene Dateien, oder der Download-Link aus dem Google-MCP-Tool `get_drive_file_download_url` als `url` (dessen Host dann in die Allowlist).

**Upload-Endpunkt:** Läuft nur, wenn `SEVDESK_UPLOAD_PORT` gesetzt ist. Der Port muss von außen per HTTPS erreichbar sein (Reverse Proxy, z. B. Coolify/Traefik), die öffentliche Adresse steht in `SEVDESK_UPLOAD_PUBLIC_URL`. Schutz: zufällige 256-Bit-ID pro Link, einmalig, mit Ablaufzeit, Größen- und Typprüfung. Der Zustand liegt in `SEVDESK_UPLOAD_DIR`, damit mehrere Prozesse des Servers (z. B. unter MetaMCP) sich einen Port und ein Postfach teilen.

| Variable | Bedeutung |
|----------|-----------|
| `SEVDESK_FETCH_ALLOWED_HOSTS` | Kommagetrennte Host-Allowlist für URL-Downloads. Auf dem Server setzen. Leer = jeder öffentliche Host. |
| `SEVDESK_FETCH_MAX_BYTES` | Größenlimit für Downloads und Uploads, Standard 20 MB |
| `SEVDESK_FETCH_TIMEOUT_MS` | Timeout pro Download, Standard 30000 |
| `GOOGLE_SERVICE_ACCOUNT_KEY` | Service-Account-JSON (roh oder Base64) |
| `GOOGLE_SERVICE_ACCOUNT_KEY_FILE` | Alternativ: Pfad zur JSON-Datei (`GOOGLE_APPLICATION_CREDENTIALS` geht auch) |
| `GOOGLE_IMPERSONATE_USER` | Optional: Workspace-User für Domain-wide Delegation |
| `SEVDESK_UPLOAD_PORT` | Port des Upload-Endpunkts. Nicht gesetzt = aus. |
| `SEVDESK_UPLOAD_BIND` | Bind-Adresse, Standard `0.0.0.0` |
| `SEVDESK_UPLOAD_PUBLIC_URL` | Öffentliche Basis-URL, z. B. `https://belege-upload.example.com` |
| `SEVDESK_UPLOAD_DIR` | Postfach-Verzeichnis, Standard `<tmp>/mcp-sevdesk-uploads` |
| `SEVDESK_UPLOAD_TTL_MINUTES` | Gültigkeit eines Upload-Links, Standard 15 |

### Bankkonten

| Tool | Beschreibung |
|------|-------------|
| `list_check_accounts` | Alle Bankkonten auflisten |
| `get_check_account` | Einzelnes Bankkonto abrufen |
| `get_check_account_balance` | Kontostand abrufen |
| `list_transactions` | Transaktionen auflisten |
| `get_transaction` | Einzelne Transaktion abrufen |
| `create_transaction` | Neue Transaktion erstellen |

### Artikel

| Tool | Beschreibung |
|------|-------------|
| `list_parts` | Alle Artikel auflisten |
| `get_part` | Einzelnen Artikel abrufen |
| `create_part` | Neuen Artikel erstellen |
| `update_part` | Artikel aktualisieren |
| `get_part_stock` | Lagerbestand abrufen |

## API-Referenz

Dieser Server basiert auf der offiziellen sevdesk API v1. Weitere Informationen zur API findest du in der [sevdesk API-Dokumentation](https://api.sevdesk.de/).

## Lizenz

MIT
