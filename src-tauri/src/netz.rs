//! Geteilte TCP-Verbindungen mit Happy Eyeballs (RFC 8305).
//!
//! Tokios `TcpStream::connect` versucht die per DNS gelieferten Adressen
//! streng nacheinander; wenn ein Adresstyp (z. B. kaputtes IPv6 im WLAN)
//! nie antwortet, blockiert der Anlauf bis zur mehrminutigen
//! Betriebssystem-Fehlzeit — genau das machte Nanomail zäh.
//!
//! `tcp_verbinden` startet IPv4 sofort und IPv6 mit 250 ms Versatz
//! daneben (RFC 8305); die erste erfolgreiche Verbindung gewinnt, der
//! andere Anlauf wird abgebrochen. Zusätzlich 10 s Timeout pro IP-
//! Adresse, damit ein toter Adresstyp nie wieder überminutenlang wartet.
//! Genutzt von IMAP (TLS-Schicht) und SMTP (Vorlauf vor Lettre).

use std::net::SocketAddr;

use anyhow::{anyhow, ensure, Context, Result};
use tokio::net::{lookup_host, TcpStream};
use tokio::time::{sleep, timeout, Duration};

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
pub(crate) async fn tcp_verbinden(host: &str, port: u16) -> Result<TcpStream> {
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

#[cfg(test)]
mod tests {
    use super::*;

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
    /// auch der Test schlägt dann trotzdem nicht fehl.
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
}
