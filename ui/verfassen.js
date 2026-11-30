// Nanomail — Verfassen-Fenster (M3.1, Editor + Signaturen ab M3.3).
// Eigenständiges Fenster: baut sich aus Query-Parametern auf, nutzt die
// bestehenden Backend-Commands und schließt sich nach dem Senden selbst.

const { invoke } = window.__TAURI__.core;
const { emit } = window.__TAURI__.event;
const dateiDialog = window.__TAURI__.dialog.open;
const aktuellesFenster = window.__TAURI__.webviewWindow.getCurrentWebviewWindow();

// (el, icon: siehe gemeinsam.js — genau eine Quelle.)
const params = new URLSearchParams(location.search);
const STANDARD_FARBE = "#c678dd";

const zustand = {
  konten: [],
  anhaenge: [],
  antwortAuf: params.get("antwortAuf") ? Number(params.get("antwortAuf")) : null,
  weiterleiten: params.get("weiterleiten") === "1",
  allenAntworten: params.get("allenAntworten") === "1",
  vorgabeKontoId: params.get("kontoId") ? Number(params.get("kontoId")) : null,
  /// Mail-ID des Entwurfs, der hier weiterbearbeitet wird (null = neu).
  entwurfVon: params.get("entwurfId") ? Number(params.get("entwurfId")) : null,
};

// (icon: siehe gemeinsam.js — genau eine Quelle.)
function fehler(text) {
  const feld = el("verfassen-fehler");
  feld.textContent = text;
  feld.classList.remove("versteckt");
}

// ------------------------------------------------------ Fensterleiste --

el("fenster-minimieren").addEventListener("click", () => aktuellesFenster.minimize());
el("fenster-maximieren").addEventListener("click", () => aktuellesFenster.toggleMaximize());
el("fenster-schliessen").addEventListener("click", () => aktuellesFenster.close());
// Doppelklick-Maximieren übernimmt die Tauri-Drag-Region der Titelleiste
// selbst — hier keinen eigenen dblclick-Handler ergänzen, sonst wird
// doppelt umgeschaltet und das Fenster springt sofort zurück.
// Größenändern per Rand-Ziehen: siehe fenster.js.

// Derselbe Fensterzoom wie im Hauptfenster. Das frühe Abfangen verhindert,
// dass der Editor bei gedrückter Strg-/Umschalt-Taste stattdessen scrollt.
let zoomFaktor = 1;
document.addEventListener(
  "wheel",
  (ereignis) => {
    if (!ereignis.ctrlKey && !ereignis.shiftKey) return;
    ereignis.preventDefault();
    const schritt = ereignis.deltaY < 0 ? 0.1 : -0.1;
    zoomFaktor = Math.min(3, Math.max(0.3, Math.round((zoomFaktor + schritt) * 10) / 10));
    aktuellesFenster.setZoom(zoomFaktor).catch(() => {});
  },
  { passive: false, capture: true },
);

const fensterTitel = zustand.entwurfVon
  ? "Entwurf bearbeiten"
  : zustand.antwortAuf
    ? (zustand.weiterleiten ? "Weiterleiten" : zustand.allenAntworten ? "Allen antworten" : "Antworten")
    : "Neue Mail";
el("fenster-titel").textContent = fensterTitel;
document.title = `${fensterTitel} — Nanomail`;

// ------------------------------------------------------------ Editor --

/// Fügt mehrzeiligen Text als Text-Knoten + <br> ein (nie als HTML —
/// so kann aus Vorlagen-Text niemals Markup entstehen).
function textAlsZeilen(ziel, text) {
  const zeilen = (text || "").split("\n");
  zeilen.forEach((zeile, index) => {
    ziel.appendChild(document.createTextNode(zeile));
    if (index < zeilen.length - 1) ziel.appendChild(document.createElement("br"));
  });
}

// Textmail-Konvention: Leerzeile trennt Absätze, ein LF bleibt ein <br>.
function textAlsAbsaetze(ziel, text) {
  for (const absatz of (text || "").replace(/\r\n?/g, "\n").split("\n\n")) {
    const p = document.createElement("p");
    textAlsZeilen(p, absatz);
    if (!absatz || absatz.endsWith("\n")) p.appendChild(document.createElement("br"));
    ziel.appendChild(p);
  }
}

function aktuellesKonto() {
  return zustand.konten.find((k) => k.id === Number(el("von-auswahl").value));
}

/// Wendet Farbe und Signatur des gewählten Von-Kontos an.
function kontoAnwenden() {
  const konto = aktuellesKonto();
  document.documentElement.style.setProperty(
    "--akzent",
    konto && konto.farbe ? konto.farbe : STANDARD_FARBE,
  );
  signaturSetzen(konto);
}

/// Signatur als eigener Block im Editor: nur bei neuen Mails, nie bei
/// Antworten/Weiterleitungen. Wechselt das Von-Konto, wird der Block ersetzt.
function signaturSetzen(konto) {
  // Ein geladener Entwurf bringt seinen Text (samt ggf. Signatur) schon
  // mit — nichts doppelt einfügen. Bei Antworten/Weiterleitungen gibt es
  // bewusst keine automatische Signatur.
  if (zustand.entwurfVon || zustand.antwortAuf) {
    document.getElementById("signatur-block")?.remove();
    return;
  }
  const editor = el("verfassen-editor");
  let block = document.getElementById("signatur-block");
  if (!konto || !konto.signatur || !konto.signatur.trim()) {
    block?.remove();
    return;
  }
  if (!block) {
    block = document.createElement("p");
    block.id = "signatur-block";
    editor.insertBefore(block, document.getElementById("zitat-block"));
  }
  block.innerHTML = "";
  block.appendChild(document.createTextNode("-- "));
  block.appendChild(document.createElement("br"));
  textAlsZeilen(block, konto.signatur.trim());
}

function auswahlBereich() {
  const editor = el("verfassen-editor");
  const auswahl = window.getSelection();
  if (!auswahl.rangeCount) return null;
  const bereich = auswahl.getRangeAt(0);
  return editor.contains(bereich.commonAncestorContainer) ? bereich : null;
}

function auswahlBloecke() {
  const editor = el("verfassen-editor");
  const bereich = auswahlBereich();
  if (!bereich) return [];
  const bloecke = [];
  for (const kind of editor.children) {
    if (/^(P|DIV)$/.test(kind.tagName)) {
      bloecke.push(kind);
    } else if (/^(UL|OL)$/.test(kind.tagName)) {
      for (const li of kind.children) {
        if (li.tagName === "LI") bloecke.push(li);
      }
    }
  }
  return bloecke.filter((block) => bereich.intersectsNode(block));
}

function auswahlBlock() {
  return auswahlBloecke()[0] || null;
}

function cursorBrEntfernen(knoten) {
  while (knoten.lastChild) {
    const kind = knoten.lastChild;
    if (kind.nodeType === Node.TEXT_NODE) break;
    if (kind.nodeName === "BR") {
      knoten.removeChild(kind);
      break;
    }
    if (kind.nodeType !== Node.ELEMENT_NODE) break;
    cursorBrEntfernen(kind);
    if (!kind.textContent && !kind.querySelector("img, hr, table")) {
      knoten.removeChild(kind);
      continue;
    }
    break;
  }
}

// WebKitGTK (die Engine der App unter Linux) umbaut beim Einfügen einer
// Liste über mehrere Absätze den Rest-Absatz in eine Schrift-Span und
// hängt einen Platzhalter-Zeilenumbruch an; Chromium erzeugt beides
// nicht. Die Reste direkt im Editor entfernen — gleiche Regeln wie beim
// Senden (editorNormalisieren) — damit der Bestand beider Engines
// identisch ist (siehe Browserprüfung in tests/ui.test.cjs).
function listeResteBereinigen(editor) {
  for (const absatz of editor.querySelectorAll("p")) {
    if (!(absatz.previousElementSibling?.matches("ul, ol") ||
          absatz.nextElementSibling?.matches("ul, ol"))) continue;
    for (const span of [...absatz.querySelectorAll("span")]) {
      const style = span.getAttribute("style") || "";
      if (span.attributes.length === 1 && /^font-family\s*:\s*var\(--schrift-sans\)\s*;?$/i.test(style)) {
        span.replaceWith(...span.childNodes);
      }
    }
    const inhalt = absatz.textContent || absatz.querySelector("img, hr, table");
    if (inhalt && absatz.lastChild?.nodeName === "BR") absatz.lastChild.remove();
  }
}

function listeSetzen(typ) {
  const editor = el("verfassen-editor");
  const block = auswahlBlock();
  if (!block) return;
  if (block.tagName !== "LI") {
    const bloecke = auswahlBloecke();
    const items = bloecke.map((eintrag) => {
      const kopie = eintrag.cloneNode(true);
      cursorBrEntfernen(kopie);
      return `<li>${kopie.innerHTML || "<br>"}</li>`;
    }).join("");
    const bereich = document.createRange();
    if (bloecke.length === 1) {
      bereich.selectNodeContents(bloecke[0]);
    } else {
      bereich.setStartBefore(bloecke[0]);
      bereich.setEndAfter(bloecke[bloecke.length - 1]);
    }
    const auswahl = window.getSelection();
    auswahl.removeAllRanges();
    auswahl.addRange(bereich);
    document.execCommand("insertHTML", false, `<${typ}>${items}</${typ}>`);
    listeResteBereinigen(editor);
    editor.focus();
    return;
  }
  document.execCommand(typ === "ol" ? "insertOrderedList" : "insertUnorderedList", false, null);
}

// Formatleiste: mousedown abfangen, damit die Auswahl im Editor bleibt.
document.querySelectorAll(".editor-leiste [data-befehl]").forEach((knopf) => {
  knopf.addEventListener("mousedown", (ereignis) => ereignis.preventDefault());
  knopf.addEventListener("click", () => {
    const befehl = knopf.dataset.befehl;
    if (befehl === "insertUnorderedList" || befehl === "insertOrderedList") {
      listeSetzen(befehl === "insertOrderedList" ? "ol" : "ul");
    } else {
      document.execCommand(befehl, false, null);
    }
    el("verfassen-editor").focus();
  });
});

el("link-knopf").addEventListener("mousedown", (ereignis) => ereignis.preventDefault());
el("link-knopf").addEventListener("click", () => {
  const eingabe = prompt("Link-Adresse:", "https://");
  if (!eingabe) return;
  const url = eingabe.trim();
  if (!/^https?:\/\/./.test(url)) {
    fehler("Bitte eine vollständige Link-Adresse angeben (beginnend mit https://).");
    return;
  }
  el("verfassen-editor").focus();
  const auswahl = window.getSelection();
  if (auswahl.isCollapsed) {
    // Nichts markiert: Link samt sichtbarem Text einfügen.
    const a = document.createElement("a");
    a.href = url;
    a.textContent = url;
    document.execCommand("insertHTML", false, a.outerHTML);
  } else {
    document.execCommand("createLink", false, url);
  }
});

// Einheitliches Schreibverhalten unabhängig von WebKitGTK-Version:
// Enter beginnt einen neuen Absatz, Umschalt + Enter nur eine neue Zeile.
// `p` statt des WebKit-Standards `div` ermöglicht den sichtbaren
// Absatzabstand aus styles.css.
document.execCommand("defaultParagraphSeparator", false, "p");
el("verfassen-editor").addEventListener("keydown", (ereignis) => {
  if ((ereignis.ctrlKey || ereignis.metaKey) && ereignis.key.toLowerCase() === "z") {
    ereignis.preventDefault();
    document.execCommand(ereignis.shiftKey ? "redo" : "undo", false, null);
    return;
  }
  if (ereignis.key !== "Enter") return;
  ereignis.preventDefault();
  document.execCommand(ereignis.shiftKey ? "insertLineBreak" : "insertParagraph", false, null);
});

// ------------------------------------------------------------- Emoji --
// Kleine eigene Emoji-Auswahl: per Knopf oder Tastenkürzel „Super + ." (die
// Windows-Taste) zu öffnen, Klick fügt das Emoji an der Schreibmarke ein.

const EMOJIS =
  "😀 😃 😄 😁 😆 😅 😂 🙂 🙃 😉 😊 😍 😘 😗 😎 🤩 🥳 🤗 🤔 😐 😴 😪 " +
  "😑 🙄 😳 😢 😭 😤 😠 😡 🥺 😱 😬 🤯 😇 🤠 🤓 🥰 😋 😜 🤪 😏 😌 " +
  "👍 👎 👌 🙏 👏 🙌 💪 👀 🎉 🎊 ✨ ⭐ 🔥 💯 ✅ ❌ ❓ ❗ ⚠️ 💡 " +
  "❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💕 🌟 ☀️ 🌈 ☕ 🍀 🎁 📅 📌 📎 ✉️"
    .split(/\s+/)
    .filter(Boolean);

let emojiAufgebaut = false;

function emojiAuswahlAufbauen() {
  if (emojiAufgebaut) return;
  emojiAufgebaut = true;
  const auswahl = el("emoji-auswahl");
  for (const emoji of EMOJIS) {
    const knopf = document.createElement("button");
    knopf.type = "button";
    knopf.tabIndex = -1;
    knopf.className = "emoji-zelle";
    knopf.textContent = emoji;
    // mousedown abfangen: die Schreibmarke im Editor bleibt erhalten.
    knopf.addEventListener("mousedown", (ereignis) => ereignis.preventDefault());
    knopf.addEventListener("click", () => {
      document.execCommand("insertText", false, emoji);
      emojiAuswahlSchliessen();
      el("verfassen-editor").focus();
    });
    auswahl.appendChild(knopf);
  }
}

function emojiAuswahlSichtbar() {
  return !el("emoji-auswahl").classList.contains("versteckt");
}

function emojiAuswahlSchliessen() {
  el("emoji-auswahl").classList.add("versteckt");
}

function emojiAuswahlUmschalten() {
  const auswahl = el("emoji-auswahl");
  if (emojiAuswahlSichtbar()) {
    emojiAuswahlSchliessen();
    return;
  }
  emojiAuswahlAufbauen();
  // Über dem Emoji-Knopf ausrichten.
  const kasten = el("emoji-knopf").getBoundingClientRect();
  auswahl.classList.remove("versteckt");
  auswahl.style.left = `${Math.max(8, kasten.left)}px`;
  auswahl.style.top = `${kasten.bottom + 4}px`;
}

el("emoji-knopf").addEventListener("mousedown", (ereignis) => ereignis.preventDefault());
el("emoji-knopf").addEventListener("click", emojiAuswahlUmschalten);

// „Super + ." (Windows-Taste + Punkt) öffnet die Auswahl.
document.addEventListener("keydown", (ereignis) => {
  if (ereignis.key === "." && (ereignis.metaKey || ereignis.getModifierState?.("Super"))) {
    ereignis.preventDefault();
    emojiAuswahlUmschalten();
  } else if (ereignis.key === "Escape" && emojiAuswahlSichtbar()) {
    emojiAuswahlSchliessen();
  } else if (ereignis.key === "Escape" && !ereignis.defaultPrevented && !el("senden-knopf").disabled) {
    aktuellesFenster.close(); // fragt bei ungespeichertem Text nach (siehe unten)
  }
});

// Strg+Enter sendet, Strg+S speichert den Entwurf. Capture-Phase, damit der
// Editor (der jedes Enter als Absatz nimmt) die Tasten nicht vorher schluckt.
document.addEventListener(
  "keydown",
  (ereignis) => {
    if (!(ereignis.ctrlKey || ereignis.metaKey)) return;
    const taste = ereignis.key.toLowerCase();
    if (taste !== "enter" && taste !== "s") return;
    ereignis.preventDefault();
    ereignis.stopPropagation();
    if (el("senden-knopf").disabled || el("entwurf-knopf").disabled) return;
    if (taste === "enter") el("verfassen-formular").requestSubmit();
    else el("entwurf-knopf").click();
  },
  true,
);

// Klick außerhalb schließt die Auswahl.
document.addEventListener("mousedown", (ereignis) => {
  if (
    emojiAuswahlSichtbar() &&
    !el("emoji-auswahl").contains(ereignis.target) &&
    ereignis.target.closest("#emoji-knopf") === null
  ) {
    emojiAuswahlSchliessen();
  }
});

// ------------------------------------------------------------- Aufbau --

async function aufbauen() {
  const formular = el("verfassen-formular");
  try {
    zustand.konten = await invoke("konten_liste");
    const auswahl = el("von-auswahl");
    for (const konto of zustand.konten) {
      const option = document.createElement("option");
      option.value = konto.id;
      option.textContent = `${konto.name} <${konto.email}>`;
      if (konto.id === zustand.vorgabeKontoId) option.selected = true;
      auswahl.appendChild(option);
    }
    // „Von“ nur zeigen, wenn es mehr als ein Konto gibt.
    el("von-label").classList.toggle("versteckt", zustand.konten.length <= 1);
    if (zustand.konten.length === 0) {
      fehler("Kein Konto vorhanden.");
      return;
    }
    auswahl.addEventListener("change", kontoAnwenden);

    // Entwurf weiterbearbeiten: gespeicherten Stand in die Felder laden.
    if (zustand.entwurfVon) {
      const entwurf = await invoke("entwurf_laden", { mailId: zustand.entwurfVon });
      formular.elements.an.value = entwurf.an || "";
      formular.elements.cc.value = entwurf.cc || "";
      formular.elements.betreff.value = entwurf.betreff || "";
      const editor = el("verfassen-editor");
      if (entwurf.html) {
        // Vom Backend bereinigt — Formatierung bleibt erhalten.
        editor.innerHTML = entwurf.html;
      } else {
        textAlsAbsaetze(editor, entwurf.text || "");
      }
    }

    // Antwort/Weiterleiten: Vorlage vom Backend holen.
    if (zustand.antwortAuf) {
      const vorlage = await invoke("antwort_vorbereiten", {
        mailId: zustand.antwortAuf,
        weiterleiten: zustand.weiterleiten,
        allenAntworten: zustand.allenAntworten,
      });
      formular.elements.an.value = vorlage.an || "";
      formular.elements.cc.value = vorlage.cc || "";
      formular.elements.betreff.value = vorlage.betreff || "";
      const editor = el("verfassen-editor");
      textAlsAbsaetze(editor, ""); // Echter erster Absatz auch beim Antworten.
      const zitat = document.createElement("div");
      zitat.id = "zitat-block";
      textAlsZeilen(zitat, (vorlage.text || "").replace(/^\n+/, ""));
      editor.appendChild(zitat);
    }

    // Ein neues Schreiben braucht wie eine Antwort einen echten ersten
    // Schreibblock. In einem komplett leeren contenteditable ignorieren
    // manche WebKitGTK-Versionen sonst den ersten Absatzwechsel.
    if (!zustand.entwurfVon && !zustand.antwortAuf) {
      const absatz = document.createElement("p");
      absatz.appendChild(document.createElement("br"));
      const editor = el("verfassen-editor");
      editor.appendChild(absatz);
      editor.classList.add("inhalt-leer");
      editor.addEventListener("input", () => {
        const kopie = editor.cloneNode(true);
        kopie.querySelector("#signatur-block")?.remove();
        editor.classList.toggle("inhalt-leer", !kopie.textContent.trim());
      });
    }

    kontoAnwenden(); // Farbe + Signatur des vorausgewählten Kontos

    // Fokus sinnvoll setzen.
    if (formular.elements.an.value) {
      const editor = el("verfassen-editor");
      editor.focus();
      window.getSelection().collapse(editor.firstChild, 0);
    } else {
      formular.elements.an.focus();
    }
    ausgangsstand = aktuellerStand();
  } catch (f) {
    fehler(String(f));
  }
}

// ------------------------------------------------- Adress-Vorschläge --
// Beim Tippen im An-/CC-Feld schlägt das Backend bekannte Adressen vor
// (bisherige Empfänger und Absender). Auswahl per Klick oder Pfeiltasten;
// es zählt immer nur der Teil hinter dem letzten Komma.

const vorschlaege = { feld: null, eintraege: [], index: -1 };
let vorschlagsAnfrage = 0;

function vorschlaegeVerbergen() {
  el("adress-vorschlaege").classList.add("versteckt");
  vorschlaege.eintraege = [];
  vorschlaege.index = -1;
}

function letzterAdressteil(wert) {
  const teile = wert.split(/[,;]/);
  return teile[teile.length - 1].trim();
}

function vorschlagUebernehmen(email) {
  const feld = vorschlaege.feld;
  const teile = feld.value.split(/[,;]/);
  teile[teile.length - 1] = " " + email;
  feld.value = teile.join(",").trimStart();
  vorschlaegeVerbergen();
  feld.focus();
}

function vorschlaegeZeichnen() {
  const liste = el("adress-vorschlaege");
  liste.innerHTML = "";
  vorschlaege.eintraege.forEach((eintrag, index) => {
    const zeile = document.createElement("button");
    zeile.type = "button";
    zeile.className = "vorschlag" + (index === vorschlaege.index ? " aktiv" : "");
    if (eintrag.name) {
      const name = document.createElement("span");
      name.className = "vorschlag-name";
      name.textContent = eintrag.name;
      zeile.appendChild(name);
    }
    const adresse = document.createElement("span");
    adresse.className = "vorschlag-adresse";
    adresse.textContent = eintrag.email;
    zeile.appendChild(adresse);
    // mousedown statt click: das Eingabefeld darf den Fokus nicht verlieren.
    zeile.addEventListener("mousedown", (ereignis) => {
      ereignis.preventDefault();
      vorschlagUebernehmen(eintrag.email);
    });
    liste.appendChild(zeile);
  });
  const kasten = vorschlaege.feld.getBoundingClientRect();
  liste.style.left = `${kasten.left}px`;
  liste.style.top = `${kasten.bottom + 4}px`;
  liste.style.width = `${kasten.width}px`;
  liste.classList.toggle("versteckt", vorschlaege.eintraege.length === 0);
}

async function vorschlaegeAktualisieren(feld) {
  const eingabe = letzterAdressteil(feld.value);
  if (eingabe.length < 2) {
    vorschlaegeVerbergen();
    return;
  }
  const anfrage = ++vorschlagsAnfrage;
  try {
    const treffer = await invoke("adress_vorschlaege", { eingabe });
    // Nur die jüngste Anfrage zählt — und nur, solange das Feld Fokus hat.
    if (anfrage !== vorschlagsAnfrage || document.activeElement !== feld) return;
    vorschlaege.feld = feld;
    vorschlaege.eintraege = treffer;
    vorschlaege.index = -1;
    vorschlaegeZeichnen();
  } catch {
    vorschlaegeVerbergen(); // Vorschläge sind Komfort — Fehler still ignorieren
  }
}

function vorschlaegeAnbinden(feld) {
  feld.addEventListener("input", () => vorschlaegeAktualisieren(feld));
  feld.addEventListener("blur", vorschlaegeVerbergen);
  feld.addEventListener("keydown", (ereignis) => {
    if (vorschlaege.eintraege.length === 0) return;
    if (ereignis.key === "ArrowDown" || ereignis.key === "ArrowUp") {
      ereignis.preventDefault();
      const schritt = ereignis.key === "ArrowDown" ? 1 : -1;
      const anzahl = vorschlaege.eintraege.length;
      vorschlaege.index = (vorschlaege.index + schritt + anzahl) % anzahl;
      vorschlaegeZeichnen();
    } else if (ereignis.key === "Enter" && vorschlaege.index >= 0) {
      ereignis.preventDefault(); // Enter übernimmt, statt zu senden
      vorschlagUebernehmen(vorschlaege.eintraege[vorschlaege.index].email);
    } else if (ereignis.key === "Tab" && !ereignis.shiftKey) {
      // Tab übernimmt den markierten Vorschlag (sonst den ersten), statt
      // zum nächsten Feld zu springen.
      ereignis.preventDefault();
      const wahl = vorschlaege.index >= 0 ? vorschlaege.index : 0;
      vorschlagUebernehmen(vorschlaege.eintraege[wahl].email);
    } else if (ereignis.key === "Escape") {
      ereignis.preventDefault(); // schließt nur die Vorschläge, nicht das Fenster
      vorschlaegeVerbergen();
    }
  });
}

vorschlaegeAnbinden(el("verfassen-formular").elements.an);
vorschlaegeAnbinden(el("verfassen-formular").elements.cc);

// Enter in den Kopf-Feldern springt zum nächsten Feld (zuletzt in den Text),
// statt das Formular abzuschicken. Gesendet wird nur per Knopf oder Strg+Enter.
// Registriert nach den Vorschlägen: ein dort übernommener Vorschlag hat
// Enter bereits verbraucht (defaultPrevented).
{
  const felder = el("verfassen-formular").elements;
  const reihenfolge = [felder.an, felder.cc, felder.betreff];
  reihenfolge.forEach((feld, index) => {
    feld.addEventListener("keydown", (ereignis) => {
      if (ereignis.key !== "Enter" || ereignis.defaultPrevented || ereignis.isComposing) return;
      ereignis.preventDefault();
      (reihenfolge[index + 1] || el("verfassen-editor")).focus();
    });
  });
}

// ------------------------------------------------------------ Anhänge --

function anhangListeZeichnen() {
  const liste = el("anhang-liste");
  liste.innerHTML = "";
  zustand.anhaenge.forEach((pfad, index) => {
    const chip = document.createElement("span");
    chip.className = "anhang-chip";
    chip.appendChild(icon("paperclip"));
    const name = document.createElement("span");
    name.textContent = pfad.split("/").pop();
    chip.appendChild(name);
    const entfernen = document.createElement("button");
    entfernen.type = "button";
    entfernen.className = "anhang-entfernen";
    entfernen.title = "Anhang entfernen";
    entfernen.appendChild(icon("x"));
    entfernen.addEventListener("click", () => {
      zustand.anhaenge.splice(index, 1);
      anhangListeZeichnen();
    });
    chip.appendChild(entfernen);
    liste.appendChild(chip);
  });
}

el("anhang-knopf").addEventListener("click", async () => {
  try {
    const auswahl = await dateiDialog({ multiple: true, title: "Dateien anhängen",
      defaultPath: await invoke("datei_standardpfad", { dateiname: null }) });
    if (!auswahl) return;
    const pfade = Array.isArray(auswahl) ? auswahl : [auswahl];
    zustand.anhaenge.push(...pfade);
    anhangListeZeichnen();
  } catch (f) {
    fehler(String(f));
  }
});

// Dateien direkt ins Fenster ziehen: Tauri liefert die Dateipfade,
// solange etwas darüber schwebt, zeigt ein Overlay den Ablage-Hinweis.
aktuellesFenster.onDragDropEvent((ereignis) => {
  const daten = ereignis.payload;
  if (daten.type === "enter" || daten.type === "over") {
    el("drop-overlay").classList.remove("versteckt");
  } else if (daten.type === "drop") {
    el("drop-overlay").classList.add("versteckt");
    zustand.anhaenge.push(...(daten.paths || []));
    anhangListeZeichnen();
  } else {
    el("drop-overlay").classList.add("versteckt");
  }
});

// ------------------------------------------------------------- Senden --

el("abbrechen-knopf").addEventListener("click", () => aktuellesFenster.close());

// Schutz vor versehentlichem Verlust: Jedes Schließen (Kreuz, Abbrechen, Esc,
// Fenster-Tastenkürzel) läuft hier durch. Verglichen wird mit dem Stand direkt
// nach dem Aufbau des Fensters; nach Senden/Entwurf ist das Schließen frei.
let ausgangsstand = null;
let schliessenErlaubt = false;

function aktuellerStand() {
  const daten = new FormData(el("verfassen-formular"));
  return JSON.stringify([
    daten.get("von"),
    daten.get("an"),
    daten.get("cc"),
    daten.get("betreff"),
    el("verfassen-editor").innerHTML,
    zustand.anhaenge,
  ]);
}

aktuellesFenster.onCloseRequested((ereignis) => {
  if (schliessenErlaubt || ausgangsstand === null || aktuellerStand() === ausgangsstand) return;
  const verwerfen = confirm(
    "Diese Mail ist noch nicht gesendet und nicht als Entwurf gespeichert.\n\n" +
      "Trotzdem schließen? Der Text geht dann verloren.",
  );
  if (!verwerfen) ereignis.preventDefault();
});

// ------------------------------------------------- Entwurf speichern --

// Wandelt den Editor-Inhalt in reinen Text um und macht dabei Link-Adressen
// sichtbar („Text (URL)“). `innerText` allein verwirft die URLs — dann zeigt
// der Text-Teil andere Ziele als der HTML-Teil, was Spamfilter als Phishing
// werten (verstecktes Link-Ziel) und die Mail aussortieren.
function editorNormalisieren(quelle) {
  const kopie = quelle.cloneNode(true);
  let ungueltig = [...kopie.querySelectorAll("p > ul, p > ol, div > ul, div > ol")]
    .find((liste) => liste.parentElement !== kopie || kopie.nodeName === "P");
  while (ungueltig) {
    const eltern = ungueltig.parentElement;
    if (eltern === kopie) {
      const huelle = document.createElement("div");
      huelle.append(...[...kopie.childNodes]);
      return editorNormalisieren(huelle);
    }
    const ersatz = document.createDocumentFragment();
    let wrapper = null;
    for (const kind of [...eltern.childNodes]) {
      const istListe = kind.nodeType === Node.ELEMENT_NODE && /^(UL|OL)$/.test(kind.tagName);
      if (istListe) {
        if (wrapper) {
          if (wrapper.textContent || wrapper.querySelector("br, img, hr, table")) {
            ersatz.appendChild(wrapper);
          }
          wrapper = null;
        }
        ersatz.appendChild(kind);
      } else {
        if (!wrapper) wrapper = document.createElement(eltern.tagName);
        wrapper.appendChild(kind);
      }
    }
    if (wrapper && (wrapper.textContent || wrapper.querySelector("br, img, hr, table"))) {
      ersatz.appendChild(wrapper);
    }
    eltern.replaceWith(ersatz);
    ungueltig = [...kopie.querySelectorAll("p > ul, p > ol, div > ul, div > ol")]
      .find((liste) => liste.parentElement !== kopie || kopie.nodeName === "P");
  }
  kopie.querySelectorAll("li").forEach(cursorBrEntfernen);
  kopie.querySelectorAll("p").forEach((absatz) => {
    const leer = !absatz.textContent && !absatz.querySelector("img, hr, table");
    if (leer && (absatz.previousElementSibling?.matches("ul, ol") || absatz.nextElementSibling?.matches("ul, ol"))) {
      absatz.remove();
    }
  });
  if (quelle.nodeName !== "P") {
    const ersatz = document.createDocumentFragment();
    let wrapper = null;
    for (const kind of [...kopie.childNodes]) {
      const block = kind.nodeType === Node.ELEMENT_NODE && /^(DIV|P|LI|UL|OL|BLOCKQUOTE|H[1-6]|TABLE|HR)$/.test(kind.tagName);
      if (block) {
        if (wrapper) {
          ersatz.appendChild(wrapper);
          wrapper = null;
        }
        ersatz.appendChild(kind);
      } else {
        if (!wrapper) wrapper = document.createElement("p");
        wrapper.appendChild(kind);
      }
    }
    if (wrapper) ersatz.appendChild(wrapper);
    kopie.replaceChildren(ersatz);
  }
  for (const span of kopie.querySelectorAll("span")) {
    const style = span.getAttribute("style") || "";
    if (span.attributes.length === 1 && /^font-family\s*:\s*var\(--schrift-sans\)\s*;?$/i.test(style)) {
      span.removeAttribute("style");
    }
  }
  return kopie;
}

function editorTextAusKnoten(knoten) {
  let text = "";
  let trennung = "";
  for (const n of knoten.childNodes) {
    const block = n.nodeType === Node.ELEMENT_NODE && /^(DIV|P|LI|UL|OL|BLOCKQUOTE|H[1-6]|TR)$/.test(n.tagName);
    const abstand = n.nodeName === "P" ? "\n\n" : "\n";
    if (n.previousSibling && (block || trennung)) text += trennung.length > abstand.length ? trennung : block ? abstand : trennung;
    trennung = "";
    if (n.nodeType === Node.TEXT_NODE) {
      text += n.textContent;
    } else if (n.nodeType === Node.ELEMENT_NODE) {
      if (n.tagName === "BR") {
        if (n.nextSibling || knoten.nodeName !== "P") text += "\n";
      } else if (n.tagName === "A") {
        const url = n.getAttribute("href") || "";
        const beschriftung = n.textContent;
        text += url && url !== beschriftung ? `${beschriftung} (${url})` : beschriftung;
      } else {
        text += editorTextAusKnoten(n);
      }
    }
    if (block) trennung = abstand;
  }
  return text;
}

function editorAlsText(knoten) {
  return editorTextAusKnoten(editorNormalisieren(knoten));
}

function editorHtml(editor) {
  return editorNormalisieren(editor).innerHTML;
}

// Nur wenn wirklich formatiert wurde (Links, Fett, Listen …), lohnt der
// HTML-Teil. Sonst reine Textmail wie in anderen Programmen — ein HTML-Teil
// ohne echte Formatierung wertet mancher Spamfilter als Bulk/Bot-Merkmal.
// Reine Struktur-Tags (div/p/br) zählen nicht als Formatierung.
function hatFormatierung(editor) {
  return (
    editorNormalisieren(editor).querySelector(
      "a[href],b,strong,i,em,u,s,strike,ul,ol,li,blockquote," +
        "h1,h2,h3,h4,h5,h6,font,code,pre,img,table,[style]",
    ) !== null
  );
}

el("entwurf-knopf").addEventListener("click", async () => {
  const daten = new FormData(el("verfassen-formular"));
  const editor = el("verfassen-editor");
  const knopf = el("entwurf-knopf");
  const knopfInhalt = [...knopf.childNodes];
  knopf.disabled = true;
  knopf.textContent = "Speichere …";
  el("verfassen-fehler").classList.add("versteckt");
  try {
    await invoke("entwurf_speichern", {
      kontoId: Number(daten.get("von")),
      formular: {
        an: daten.get("an"),
        cc: daten.get("cc"),
        betreff: daten.get("betreff"),
        text: editorAlsText(editor),
        html: hatFormatierung(editor) ? editorHtml(editor) : null,
        anhaenge: zustand.anhaenge,
        antwort_auf: null,
        weiterleiten: false,
        entwurf_von: zustand.entwurfVon, // alter Stand wird ersetzt
      },
    });
    // Hauptfenster informieren (Statuszeile + Liste), dann schließen.
    await emit("entwurf:gespeichert", {});
    schliessenErlaubt = true;
    aktuellesFenster.close();
  } catch (f) {
    fehler(String(f));
    knopf.replaceChildren(...knopfInhalt);
    knopf.disabled = false;
  }
});

el("verfassen-formular").addEventListener("submit", async (ereignis) => {
  ereignis.preventDefault();
  const daten = new FormData(ereignis.target);
  const editor = el("verfassen-editor");
  if (!String(daten.get("betreff")).trim() && !confirm("Diese Mail hat keinen Betreff.\n\nTrotzdem senden?")) {
    ereignis.target.elements.betreff.focus();
    return;
  }
  const knopf = el("senden-knopf");
  knopf.disabled = true;
  knopf.textContent = "Sende …";
  el("verfassen-fehler").classList.add("versteckt");
  try {
    // Feldnamen entsprechen dem Rust-Struct SendeFormular (snake_case).
    // text = reine Textfassung, html = formatierte Fassung (das Backend
    // bereinigt sie und baut daraus eine multipart/alternative-Mail).
    await invoke("mail_senden", {
      kontoId: Number(daten.get("von")),
      formular: {
        an: daten.get("an"),
        cc: daten.get("cc"),
        betreff: daten.get("betreff"),
        text: editorAlsText(editor),
        html: hatFormatierung(editor) ? editorHtml(editor) : null,
        anhaenge: zustand.anhaenge,
        antwort_auf: zustand.antwortAuf,
        weiterleiten: zustand.weiterleiten,
        entwurf_von: zustand.entwurfVon, // Entwurf wird nach dem Senden entfernt
      },
    });
    // Hauptfenster informieren, dann schließen.
    await emit("mail:gesendet", {});
    schliessenErlaubt = true;
    aktuellesFenster.close();
  } catch (f) {
    fehler(String(f));
    // Ungültige Empfängeradresse (Meldung kommt vom Backend): Cursor ins Feld.
    if (String(f).includes("Empfängeradresse")) ereignis.target.elements.an.focus();
    knopf.disabled = false;
    knopf.innerHTML = "";
    knopf.appendChild(icon("paper-plane-tilt"));
    knopf.append(" Senden");
  }
});

aufbauen();
