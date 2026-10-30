//! Dünne IMAP-Netzwerk-Schicht auf `async-imap`.
//!
//! Immer TLS auf dem konfigurierten Port (Standard 993) — niemals
//! STARTTLS-Downgrade. Enthält bewusst keine Sync-Entscheidungen
//! (die liegen getestet in `sync.rs`) und loggt nie Mail-Inhalte
//! oder Zugangsdaten.

use std::net::SocketAddr;
use std::sync::Arc;

use anyhow::{anyhow, ensure, Context, Result};
use async_imap::types::NameAttribute;
use futures::TryStreamExt;
use rustls_pki_types::pem::PemObject;
use rustls_pki_types::{CertificateDer, ServerName};
use tokio::net::{lookup_host, TcpStream};
use tokio::time::{sleep, timeout, Duration};
use tokio_rustls::client::TlsStream;
use tokio_rustls::TlsConnector;

type Session = async_imap::Session<TlsStream<TcpStream>>;

/// Versatz (RFC 8305), nach dem IPv6-Anläufe neben IPv4 gestartet werden.
const IPV6_VERZOEGERUNG: Duration = Duration::from_millis(250);
/// Wartezeit pro IP-Adresse beim Verbindungsaufbau, damit ein toter
/// Adresstyp nicht ewig blockiert.
const TCP_TIMEOUT: Duration = Duration::from_secs(10);

/// Trennt Adressen nach Familie: (IPv4, IPv6), Reihenfolge bleibt erhalten.
fn familien_trennen(adressen: &[SocketAddr]) -> (Vec<SocketAddr>, Vec<SocketAddr>) {
    (
        adressen.iter().filter(|a| a.is_ipv4()).copied().collect(),
        adressen.iter().filter(|a| a.is_ipv6()).copied().collect(),
    )
}

/// Baut TCP-Verbindungen zu jeder Adresse der Liste auf, bis eine klappt
/// (mit `TCP_TIMEOUT` pro Versuch) — wie Tokios `connect`, nur mit Timeout.
async fn tcp_nacheinander(adressen: Vec<SocketAddr>, host: String, port: u16) -> Result<TcpStream> {
    let mut fehlermeldungen: Vec<String> = Vec::new();
    for adresse in &adressen {
        match timeout(TCP_TIMEOUT, TcpStream::connect(adresse)).await {
            Ok(Ok(tcp)) => {
                tracing::debug!(host, port, adresse = %adresse, "TCP-Verbindung aufgebaut");
                return Ok(tcp);
            }
            Ok(Err(fehler)) => fehlermeldungen.push(format!("{adresse}: {fehler}")),
            Err(_) => fehlermeldungen.push(format!("{adresse}: Zeitüberschreitung")),
        }
    }
    Err(anyhow!(
        "Server {host}:{port} nicht erreichbar ({})",
        fehlermeldungen.join("; ")
    ))
}

/// Ein Ordner, wie ihn der Server per LIST meldet.
#[derive(Debug)]
pub struct OrdnerEintrag {
    pub name: String,
    pub anzeige_name: String,
    /// Sonderrolle aus SPECIAL-USE (RFC 6154), z. B. `gesendet`.
    pub rolle: Option<String>,
}

/// Zustand eines Ordners nach SELECT.
#[derive(Debug)]
pub struct OrdnerStatus {
    pub uidvalidity: u32,
    pub anzahl: u32,
}

/// Rohdaten eines Mail-Kopfs aus dem Fetch.
#[derive(Debug)]
pub struct KopfDaten {
    pub uid: u32,
    pub gelesen: bool,
    /// IMAP \Answered — auf die Mail wurde geantwortet.
    pub beantwortet: bool,
    /// Aus der BODYSTRUCTURE-Antwort abgeleitet (siehe `sync::struktur_hat_anhang`).
    pub hat_anhang: bool,
    pub header: Vec<u8>,
}

pub struct ImapVerbindung {
    session: Session,
}

impl ImapVerbindung {
    /// Baut eine TLS-Verbindung auf und meldet sich an.
    pub async fn verbinden(host: &str, port: u16, benutzer: &str, passwort: &str) -> Result<Self> {
        let tls = tls_verbinden(host, port).await?;
        let mut client = async_imap::Client::new(tls);
        // Erst die Server-Begrüßung („* OK …“) abwarten: manche Provider
        // (z. B. Infomaniak) verwerfen Kommandos, die vorher eintreffen,
        // und kappen die Verbindung dann kommentarlos.
        client
            .read_response()
            .await
            .context("Server-Begrüßung lesen")?
            .ok_or_else(|| anyhow!("Server {host} hat die Verbindung sofort beendet"))?;
        let session = client
            .login(benutzer, passwort)
            .await
            .map_err(|(fehler, _)| anyhow!("IMAP-Anmeldung abgelehnt: {fehler}"))?;
        tracing::info!(host, port, "IMAP-Anmeldung erfolgreich");
        Ok(Self { session })
    }

    /// Meldet sich mit einem Microsoft-Zugangs-Token an (XOAUTH2, M6).
    /// Ablauf wie bei `verbinden`, nur der SASL-Mechanismus unterscheidet
    /// sich — kein Passwort wird übertragen.
    pub async fn verbinden_mit_token(
        host: &str,
        port: u16,
        benutzer: &str,
        token: &str,
    ) -> Result<Self> {
        let tls = tls_verbinden(host, port).await?;
        let mut client = async_imap::Client::new(tls);
        client
            .read_response()
            .await
            .context("Server-Begrüßung lesen")?
            .ok_or_else(|| anyhow!("Server {host} hat die Verbindung sofort beendet"))?;
        let antwort = Xoauth2 {
            benutzer: benutzer.to_string(),
            token: token.to_string(),
        };
        let session = client
            .authenticate("XOAUTH2", antwort)
            .await
            .map_err(|(fehler, _)| anyhow!("IMAP-Anmeldung abgelehnt: {fehler}"))?;
        tracing::info!(host, port, "IMAP-Anmeldung erfolgreich (Microsoft)");
        Ok(Self { session })
    }

    /// Listet alle auswählbaren Ordner.
    pub async fn ordner_auflisten(&mut self) -> Result<Vec<OrdnerEintrag>> {
        let namen: Vec<_> = self
            .session
            .list(Some(""), Some("*"))
            .await
            .context("Ordnerliste anfragen (LIST)")?
            .try_collect()
            .await
            .context("Ordnerliste lesen")?;

        let mut ordner = Vec::new();
        for name in namen {
            if name
                .attributes()
                .iter()
                .any(|a| matches!(a, NameAttribute::NoSelect))
            {
                continue;
            }
            let voller_name = name.name().to_string();
            let letzter_teil = match name.delimiter() {
                Some(trenner) if !trenner.is_empty() => voller_name
                    .rsplit(trenner)
                    .next()
                    .unwrap_or(&voller_name)
                    .to_string(),
                _ => voller_name.clone(),
            };
            let rolle = name
                .attributes()
                .iter()
                .find_map(|attribut| {
                    Some(match attribut {
                        NameAttribute::Sent => "gesendet",
                        NameAttribute::Drafts => "entwuerfe",
                        NameAttribute::Trash => "papierkorb",
                        NameAttribute::Junk => "spam",
                        NameAttribute::Archive => "archiv",
                        _ => return None,
                    })
                })
                // Ohne SPECIAL-USE-Angabe: Rolle aus dem Namen raten.
                .or_else(|| super::sync::rolle_aus_name(&letzter_teil));
            let anzeige_name = if voller_name.eq_ignore_ascii_case("INBOX") {
                "Posteingang".to_string()
            } else {
                letzter_teil
            };
            ordner.push(OrdnerEintrag {
                name: voller_name,
                anzeige_name,
                rolle: rolle.map(str::to_string),
            });
        }
        Ok(ordner)
    }

    /// Legt eine Nachricht (Rohbytes) in einem Ordner ab — mit den
    /// angegebenen IMAP-Flags (Gesendet-Ablage: `(\Seen)`,
    /// Entwürfe: `(\Draft \Seen)`).
    pub async fn nachricht_ablegen(&mut self, ordner: &str, roh: &[u8], flags: &str) -> Result<()> {
        self.session
            .append(ordner, Some(flags), None, roh)
            .await
            .with_context(|| format!("Nachricht in „{ordner}“ ablegen (APPEND)"))
    }

    /// Wählt einen Ordner aus; alle folgenden UID-Operationen beziehen
    /// sich auf ihn.
    pub async fn ordner_waehlen(&mut self, name: &str) -> Result<OrdnerStatus> {
        let postfach = self
            .session
            .select(name)
            .await
            .with_context(|| format!("Ordner „{name}“ auswählen"))?;
        let uidvalidity = postfach
            .uid_validity
            .ok_or_else(|| anyhow!("Server liefert keine UIDVALIDITY für „{name}“"))?;
        Ok(OrdnerStatus {
            uidvalidity,
            anzahl: postfach.exists,
        })
    }

    /// Liefert alle UIDs des gewählten Ordners samt Gelesen- und
    /// Beantwortet-Flag.
    pub async fn uid_stand(&mut self, anzahl: u32) -> Result<Vec<(u32, bool, bool)>> {
        if anzahl == 0 {
            return Ok(Vec::new());
        }
        let fetches: Vec<_> = self
            .session
            .uid_fetch("1:*", "(UID FLAGS)")
            .await
            .context("UID-Stand anfragen")?
            .try_collect()
            .await
            .context("UID-Stand lesen")?;
        let mut stand = Vec::with_capacity(fetches.len());
        for fetch in &fetches {
            if let Some(uid) = fetch.uid {
                stand.push((uid, ist_gelesen(fetch), ist_beantwortet(fetch)));
            }
        }
        Ok(stand)
    }

    /// Lädt die Kopfzeilen der angegebenen UIDs (setzt kein \Seen-Flag).
    pub async fn koepfe_laden(&mut self, uids: &[u32]) -> Result<Vec<KopfDaten>> {
        if uids.is_empty() {
            return Ok(Vec::new());
        }
        let sequenz = super::sync::uid_sequenz(uids);
        // BODYSTRUCTURE liefert den Aufbau der Mail gleich mit — daraus
        // wird das Anhang-Kennzeichen abgeleitet, ohne die Mail zu laden.
        let fetches: Vec<_> = self
            .session
            .uid_fetch(&sequenz, "(UID FLAGS BODYSTRUCTURE RFC822.HEADER)")
            .await
            .context("Kopfzeilen anfragen")?
            .try_collect()
            .await
            .context("Kopfzeilen lesen")?;
        let mut koepfe = Vec::with_capacity(fetches.len());
        for fetch in &fetches {
            let Some(uid) = fetch.uid else { continue };
            koepfe.push(KopfDaten {
                uid,
                gelesen: ist_gelesen(fetch),
                beantwortet: ist_beantwortet(fetch),
                hat_anhang: fetch
                    .bodystructure()
                    .is_some_and(super::sync::struktur_hat_anhang),
                header: fetch.header().unwrap_or_default().to_vec(),
            });
        }
        Ok(koepfe)
    }

    /// Lädt die komplette Nachricht (ohne das \Seen-Flag zu setzen —
    /// „gelesen“ wird bewusst separat gesetzt).
    pub async fn nachricht_laden(&mut self, uid: u32) -> Result<Vec<u8>> {
        let fetches: Vec<_> = self
            .session
            .uid_fetch(uid.to_string(), "(UID BODY.PEEK[])")
            .await
            .context("Nachricht anfragen")?
            .try_collect()
            .await
            .context("Nachricht lesen")?;
        let fetch = fetches
            .iter()
            .find(|f| f.uid == Some(uid))
            .ok_or_else(|| anyhow!("Server lieferte die Nachricht nicht"))?;
        let body = fetch
            .body()
            .ok_or_else(|| anyhow!("Nachricht ohne Inhalt geliefert"))?;
        Ok(body.to_vec())
    }

    /// Sucht im gewählten Ordner direkt auf dem Server. `TEXT` umfasst
    /// Kopfzeilen und Nachrichtentext, ohne dass Nanomail dafür alle Mails
    /// und insbesondere deren Anhänge lokal herunterladen muss.
    pub async fn volltext_suchen(&mut self, eingabe: &str) -> Result<Vec<u32>> {
        let suchbegriffe = eingabe
            .split_whitespace()
            .map(|wort| {
                let sicher = wort
                    .replace(['\r', '\n'], " ")
                    .replace('\\', "\\\\")
                    .replace('"', "\\\"");
                format!("TEXT \"{sicher}\"")
            })
            .collect::<Vec<_>>();
        if suchbegriffe.is_empty() {
            return Ok(Vec::new());
        }
        let uids = self
            .session
            .uid_search(suchbegriffe.join(" "))
            .await
            .context("Volltextsuche auf dem Mailserver")?;
        Ok(uids.into_iter().collect())
    }

    /// Setzt das \Seen-Flag auf dem Server (Quelle der Wahrheit).
    pub async fn als_gelesen_markieren(&mut self, uid: u32) -> Result<()> {
        let _antworten: Vec<_> = self
            .session
            .uid_store(uid.to_string(), "+FLAGS.SILENT (\\Seen)")
            .await
            .context("Gelesen-Flag setzen")?
            .try_collect()
            .await
            .context("Antwort auf Flag-Änderung lesen")?;
        Ok(())
    }

    /// Entfernt das \Seen-Flag auf dem Server — die Mail gilt wieder als
    /// ungelesen (Kontextmenü „Als ungelesen markieren“).
    pub async fn als_ungelesen_markieren(&mut self, uid: u32) -> Result<()> {
        let _antworten: Vec<_> = self
            .session
            .uid_store(uid.to_string(), "-FLAGS.SILENT (\\Seen)")
            .await
            .context("Gelesen-Flag entfernen")?
            .try_collect()
            .await
            .context("Antwort auf Flag-Änderung lesen")?;
        Ok(())
    }

    /// Setzt das \Answered-Flag auf dem Server (nach dem Senden einer
    /// Antwort auf die Mail).
    pub async fn als_beantwortet_markieren(&mut self, uid: u32) -> Result<()> {
        let _antworten: Vec<_> = self
            .session
            .uid_store(uid.to_string(), "+FLAGS.SILENT (\\Answered)")
            .await
            .context("Beantwortet-Flag setzen")?
            .try_collect()
            .await
            .context("Antwort auf Flag-Änderung lesen")?;
        Ok(())
    }

    /// Verschiebt eine Nachricht aus dem gewählten Ordner in einen anderen
    /// (z. B. in den Papierkorb). Nutzt UID MOVE; kann der Server das nicht,
    /// greift der Fallback COPY + \Deleted + EXPUNGE.
    pub async fn verschieben(&mut self, uid: u32, ziel: &str) -> Result<()> {
        self.mehrere_verschieben(std::slice::from_ref(&uid), ziel)
            .await
    }

    /// Verschiebt mehrere Nachrichten in einem Rutsch (eine UID-Menge,
    /// ein Server-Durchgang) — deutlich schneller als einzelne Aufrufe.
    pub async fn mehrere_verschieben(&mut self, uids: &[u32], ziel: &str) -> Result<()> {
        let menge = uid_menge(uids)?;
        match self.session.uid_mv(menge.clone(), ziel).await {
            Ok(()) => Ok(()),
            Err(fehler) => {
                tracing::debug!("UID MOVE nicht möglich, Fallback über COPY: {fehler}");
                self.session
                    .uid_copy(menge.clone(), ziel)
                    .await
                    .with_context(|| format!("Nachrichten nach „{ziel}“ kopieren"))?;
                self.mehrere_endgueltig_loeschen(uids).await
            }
        }
    }

    /// Löscht eine Nachricht endgültig aus dem gewählten Ordner:
    /// \Deleted-Flag setzen und expungen. Bevorzugt UID EXPUNGE (entfernt
    /// gezielt nur diese Nachricht); ohne UIDPLUS-Erweiterung bleibt nur
    /// das normale EXPUNGE des ganzen Ordners.
    pub async fn endgueltig_loeschen(&mut self, uid: u32) -> Result<()> {
        self.mehrere_endgueltig_loeschen(std::slice::from_ref(&uid))
            .await
    }

    /// Löscht mehrere Nachrichten in einem Rutsch endgültig.
    pub async fn mehrere_endgueltig_loeschen(&mut self, uids: &[u32]) -> Result<()> {
        let menge = uid_menge(uids)?;
        let _antworten: Vec<_> = self
            .session
            .uid_store(menge.clone(), "+FLAGS.SILENT (\\Deleted)")
            .await
            .context("Löschen-Flag setzen")?
            .try_collect()
            .await
            .context("Antwort auf Flag-Änderung lesen")?;

        match self.session.uid_expunge(menge.clone()).await {
            Ok(antworten) => {
                let _: Vec<_> = antworten
                    .try_collect()
                    .await
                    .context("UID-EXPUNGE-Antwort lesen")?;
                return Ok(());
            }
            Err(fehler) => {
                tracing::debug!("UID EXPUNGE nicht möglich, Fallback auf EXPUNGE: {fehler}");
            }
        }
        let _: Vec<_> = self
            .session
            .expunge()
            .await
            .context("EXPUNGE ausführen")?
            .try_collect()
            .await
            .context("EXPUNGE-Antwort lesen")?;
        Ok(())
    }

    /// Wartet per IMAP IDLE auf Neuigkeiten im gewählten Ordner.
    /// Liefert die Verbindung zurück plus `true`, wenn der Server etwas
    /// gemeldet hat (`false` = Zeit abgelaufen, einfach weiterlauschen).
    pub async fn warte_auf_neuigkeiten(self, dauer: std::time::Duration) -> Result<(Self, bool)> {
        use async_imap::extensions::idle::IdleResponse;
        let mut idle = self.session.idle();
        idle.init().await.context("IDLE starten")?;
        let (warten, _abbruch) = idle.wait_with_timeout(dauer);
        let antwort = warten.await.context("IDLE warten")?;
        let session = idle.done().await.context("IDLE beenden")?;
        Ok((
            Self { session },
            matches!(antwort, IdleResponse::NewData(_)),
        ))
    }

    pub async fn abmelden(mut self) {
        // Fehler beim Abmelden sind unkritisch — Verbindung fällt ohnehin zu.
        if let Err(fehler) = self.session.logout().await {
            tracing::debug!("IMAP-Abmeldung fehlgeschlagen: {fehler}");
        }
    }
}

fn ist_gelesen(fetch: &async_imap::types::Fetch) -> bool {
    fetch
        .flags()
        .any(|flag| matches!(flag, async_imap::types::Flag::Seen))
}

fn ist_beantwortet(fetch: &async_imap::types::Fetch) -> bool {
    fetch
        .flags()
        .any(|flag| matches!(flag, async_imap::types::Flag::Answered))
}

/// Baut aus mehreren UIDs eine IMAP-Mengenangabe („1,2,3“) für genau
/// einen Server-Durchgang (Sammel-Verschieben/-Löschen).
fn uid_menge(uids: &[u32]) -> Result<String> {
    if uids.is_empty() {
        return Err(anyhow::anyhow!("keine Nachrichten gewählt"));
    }
    Ok(uids
        .iter()
        .map(|uid| uid.to_string())
        .collect::<Vec<_>>()
        .join(","))
}

/// SASL-Antwort für XOAUTH2: `user=<mail>` + Bearer-Token.
/// Das Token steht nie im Log — nur die Anmeldung selbst wird gemeldet.
struct Xoauth2 {
    benutzer: String,
    token: String,
}

impl async_imap::Authenticator for Xoauth2 {
    type Response = Vec<u8>;

    fn process(&mut self, _herausforderung: &[u8]) -> Vec<u8> {
        format!(
            "user={}\x01auth=Bearer {}\x01\x01",
            self.benutzer, self.token
        )
        .into_bytes()
    }
}

/// Verwandelt das Ergebnis eines Verbindungstasks (Join + Verbindung) in
/// einen normalen Fehlerwert.
fn auf_tcp_stream(
    join: std::result::Result<
        std::result::Result<TcpStream, anyhow::Error>,
        tokio::task::JoinError,
    >,
) -> Result<TcpStream> {
    join.map_err(|bei| anyhow!("{bei}")).and_then(|inner| inner)
}

/// Baut die TCP-Verbindung Happy-Eyeballs-artig auf (RFC 8305): IPv4 startet
/// sofort, IPv6 mit kleinem Versatz daneben; die erste erfolgreiche
/// Verbindung gewinnt, der andere Anlauf wird abgebrochen. So schlägt ein
/// nicht erreichbarer Adresstyp (z. B. kaputtes IPv6 im Netz) nicht mehr auf
/// die gesamte Wartezeit durch — vorher blockierte ein toter Anlauf bis zur
/// mehrminutigen Betriebssystem-Fehlzeit.
async fn tcp_verbinden(host: &str, port: u16) -> Result<TcpStream> {
    // Eigenbesitz, damit beide Verbindungsanläufe unabhängig davon laufen.
    let host = host.to_string();
    let adressen: Vec<SocketAddr> = lookup_host((host.as_str(), port))
        .await
        .with_context(|| format!("Servername {host} konnte nicht aufgelöst werden"))?
        .collect();
    ensure!(!adressen.is_empty(), "Server {host} liefert keine Adresse");

    let (v4, v6) = familien_trennen(&adressen);
    if v4.is_empty() || v6.is_empty() {
        // Nur eine Adressfamilie vorhanden — nichts zu parallelisieren.
        return tcp_nacheinander(if v4.is_empty() { v6 } else { v4 }, host, port).await;
    }

    let mut v4_versuch = tokio::spawn(tcp_nacheinander(v4, host.clone(), port));
    let host6 = host.clone();
    let mut v6_versuch = tokio::spawn(async move {
        sleep(IPV6_VERZOEGERUNG).await;
        tcp_nacheinander(v6, host6, port).await
    });

    tokio::select! {
        vier = &mut v4_versuch => {
            match auf_tcp_stream(vier) {
                Ok(tcp) => {
                    v6_versuch.abort();
                    Ok(tcp)
                }
                Err(fehler_v4) => {
                    // IPv4 komplett gescheitert — IPv6 allein auslaufen lassen.
                    auf_tcp_stream(v6_versuch.await).map_err(|fehler_v6| {
                        anyhow!(
                            "Server {host}:{port} nicht erreichbar (IPv4: {fehler_v4}; IPv6: {fehler_v6})"
                        )
                    })
                }
            }
        }
        sechs = &mut v6_versuch => {
            match auf_tcp_stream(sechs) {
                Ok(tcp) => {
                    v4_versuch.abort();
                    Ok(tcp)
                }
                Err(fehler_v6) => {
                    // IPv6 komplett gescheitert — IPv4 allein auslaufen lassen.
                    auf_tcp_stream(v4_versuch.await).map_err(|fehler_v4| {
                        anyhow!(
                            "Server {host}:{port} nicht erreichbar (IPv4: {fehler_v4}; IPv6: {fehler_v6})"
                        )
                    })
                }
            }
        }
    }
}

/// Baut die TLS-Verbindung mit Zertifikatsprüfung auf.
///
/// `NANOMAIL_EXTRA_CA` (Pfad zu einer PEM-Datei) fügt der Vertrauensliste
/// eine zusätzliche CA hinzu — für Tests mit lokalem Mailserver. Die
/// Zertifikatsprüfung selbst wird niemals abgeschaltet.
async fn tls_verbinden(host: &str, port: u16) -> Result<TlsStream<TcpStream>> {
    let mut wurzeln = rustls::RootCertStore::empty();
    wurzeln.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());

    if let Ok(pfad) = std::env::var("NANOMAIL_EXTRA_CA") {
        let mut anzahl = 0usize;
        for zertifikat in CertificateDer::pem_file_iter(&pfad)
            .with_context(|| format!("Zusatz-CA {pfad} lesen"))?
        {
            let zertifikat = zertifikat.context("Zusatz-CA parsen")?;
            wurzeln.add(zertifikat).context("Zusatz-CA übernehmen")?;
            anzahl += 1;
        }
        tracing::warn!(pfad, anzahl, "Zusätzliche Test-CA(s) geladen");
    }

    let konfig = rustls::ClientConfig::builder()
        .with_root_certificates(wurzeln)
        .with_no_client_auth();
    let verbinder = TlsConnector::from(Arc::new(konfig));

    let tcp = tcp_verbinden(host, port).await?;
    let server_name = ServerName::try_from(host.to_string())
        .with_context(|| format!("Ungültiger Servername „{host}“"))?;
    let tls = verbinder
        .connect(server_name, tcp)
        .await
        .with_context(|| format!("TLS-Verbindung zu {host} fehlgeschlagen"))?;
    if port != 993 {
        tracing::info!(
            host,
            port,
            "IMAP über Nicht-Standard-Port verbunden (TLS aktiv)"
        );
    }
    Ok(tls)
}

#[cfg(test)]
mod tests {
    use super::*;
    use async_imap::Authenticator;

    #[test]
    fn xoauth2_antwort_hat_vorgeschriebenes_format() {
        let mut auth = Xoauth2 {
            benutzer: "a@b.de".into(),
            token: "TOKEN".into(),
        };
        let antwort = auth.process(&[]);
        assert_eq!(antwort, b"user=a@b.de\x01auth=Bearer TOKEN\x01\x01");
    }

    #[test]
    fn familien_trennen_teilt_nach_adressfamilie() {
        let adressen: Vec<SocketAddr> = [
            "83.166.143.45:993",
            "[2001:1600:0:aaaa::1:2]:993",
            "185.74.64.18:993",
            "[2603:1026:c0d:82f::2]:993",
        ]
        .iter()
        .map(|s| s.parse().unwrap())
        .collect();
        let (v4, v6) = familien_trennen(&adressen);
        assert!(v4.iter().all(|a| a.is_ipv4()));
        assert!(v6.iter().all(|a| a.is_ipv6()));
        assert_eq!(v4.len(), 2);
        assert_eq!(v6.len(), 2);
    }

    #[test]
    fn familien_trennen_vertraegt_leere_familien() {
        let nur_v4: Vec<SocketAddr> = ["83.166.143.45:993".parse().unwrap()].to_vec();
        let (v4, v6) = familien_trennen(&nur_v4);
        assert_eq!(v4.len(), 1);
        assert!(v6.is_empty());
    }

    /// Rauchtest für die Anlauf-Wettlauf-Logik: Ein Port, den wirklich eine
    /// Adressfamilie erreicht, muss gewinnen — auch wenn die andere Familie
    /// sofort scheitert. Löst `localhost` zu beiden Familien auf (üblich auf
    /// Linux), läuft der IPv6-Anlauf an und scheitert umgehend (Verbindung
    /// verweigert) — der IPv4-Anlauf zum Hörer muss das Rennen gewinnen.
    /// Löst `localhost` nur zu einer Familie auf, läuft der serielle Pfad;
    /// der Test schlägt auch dann nicht fehl.
    #[tokio::test]
    async fn tcp_verbinden_gewinnt_erreichbare_familie() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("Test-Hörer binden");
        let port = listener.local_addr().expect("lokale Adresse").port();

        let stream = tcp_verbinden("localhost", port).await.expect("verbinden");
        assert_eq!(
            stream.peer_addr().expect("Gegenstelle").is_ipv4(),
            listener.local_addr().expect("lokale Adresse").is_ipv4(),
            "genommene Verbindung gehört zur Familie des Hörers"
        );
    }

    /// Verweigern beide Adressfamilien sofort die Verbindung, muss das mit
    /// einer verständlichen Fehlermeldung enden — ohne Hängen und ohne
    /// Panik. Der abgebaute Test-Hörer macht den Port unerreichbar.
    #[tokio::test]
    async fn tcp_verbinden_scheitert_verstaendlich_wenn_beide_familien_verweigern() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("Test-Hörer binden");
        let port = listener.local_addr().expect("lokale Adresse").port();
        drop(listener);

        let fehler = tcp_verbinden("localhost", port)
            .await
            .expect_err("verbinden");
        assert!(
            fehler.to_string().contains("nicht erreichbar"),
            "unerwartete Meldung: {fehler}"
        );
    }

    #[test]
    fn uid_menge_fasst_mehrere_zusammen() {
        assert_eq!(uid_menge(&[7]).unwrap(), "7");
        assert_eq!(uid_menge(&[3, 1, 2]).unwrap(), "3,1,2");
    }

    #[test]
    fn uid_menge_ohne_auswahl_ist_fehler() {
        assert!(uid_menge(&[]).is_err());
    }
}
