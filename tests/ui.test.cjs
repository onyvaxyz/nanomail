const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const { chromium, webkit } = require("playwright");
const server = require("./preview.cjs");
let base;
before(async () => {
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => new Promise(resolve => server.close(resolve)));

for (const [name, engine] of Object.entries({ chromium, webkit })) {
  test(`${name}: Editor, Text-Roundtrip, Kontrast, Theme und Kalender`, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, deviceScaleFactor: 2 });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.goto(base + "/verfassen.html");
    for (const feld of ["an", "cc", "betreff"]) {
      assert.equal(await page.getAttribute(`input[name="${feld}"]`, "spellcheck"), "false");
    }
    assert.equal(await page.getAttribute("#verfassen-editor", "spellcheck"), "true");
    assert.equal(await page.getAttribute("#verfassen-editor", "lang"), "de");
    for (const [query, mitSignatur] of [["", true], ["?antwortAuf=1", false], ["?antwortAuf=1&allenAntworten=1", false]]) {
      await page.goto(base + "/verfassen.html" + query);
      if (mitSignatur) {
        await page.waitForSelector("#signatur-block");
      } else {
        // Antworten/Weiterleitungen bekommen bewusst keine Signatur
        // (verfassen.js: signaturSetzen), dafür ein Zitat der Vorlage.
        await page.waitForSelector("#zitat-block");
        assert.equal(await page.locator("#signatur-block").count(), 0);
        assert.match(await page.locator("#zitat-block").innerText(), /Am Freitag schrieb Team:\n> Bitte nimm am Termin teil\./);
      }
      assert.equal(await page.locator("#verfassen-editor > p").count(), mitSignatur ? 2 : 1);
      // Tatsächliche Tastaturbefehle, keine Simulation der entstehenden Tags.
      await page.locator("#verfassen-editor").focus();
      await page.keyboard.press("Control+Home");
      await page.keyboard.type("Erste Zeile");
      await page.keyboard.press("Enter");
      await page.keyboard.type("Zweiter Absatz");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("Einfache Zeile");
      const ergebnis = await page.evaluate(() => {
        const editor = document.getElementById("verfassen-editor");
        const ps = [...editor.querySelectorAll(":scope > p")];
        return { text: editorAlsText(editor), p: ps.map(p => p.innerHTML), abstand: ps[1].offsetTop - ps[0].offsetTop,
          zeilenhoehe: parseFloat(getComputedStyle(ps[0]).lineHeight) };
      });
      assert.match(ergebnis.text, mitSignatur
        ? /^Erste Zeile\n\nZweiter Absatz\nEinfache Zeile\n\n-- \nAnna Beispiel/
        : /^Erste Zeile\n\nZweiter Absatz\nEinfache Zeile\n\nAm Freitag schrieb Team:\n> Bitte nimm am Termin teil\./);
      assert.ok(ergebnis.abstand > ergebnis.zeilenhoehe + 5, JSON.stringify(ergebnis));
      assert.match(ergebnis.p[1], /Zweiter Absatz<br>Einfache Zeile/);
      await page.keyboard.press("Control+z");
      assert.ok(!(await page.locator("#verfassen-editor").innerText()).includes("Einfache Zeile"));
    }
    for (const [befehl, tag] of [["insertUnorderedList", "ul"], ["insertOrderedList", "ol"]]) {
      await page.goto(base + "/verfassen.html");
      await page.waitForSelector("#signatur-block");
      await page.locator("#verfassen-editor").focus();
      await page.keyboard.press("Control+Home");
      await page.keyboard.type("One");
      await page.click(`[data-befehl="${befehl}"]`);
      await page.keyboard.press("Enter");
      await page.keyboard.type("Two");
      await page.keyboard.press("Shift+Enter");
      await page.keyboard.type("Three");
      const ergebnis = await page.evaluate(() => {
        const editor = document.getElementById("verfassen-editor");
        return { html: editor.innerHTML, text: editorAlsText(editor), ausgabe: editorHtml(editor) };
      });
      const erwartet = `<${tag}><li>One</li><li>Two<br>Three</li></${tag}><p id="signatur-block">-- <br>Anna Beispiel<br>Nanomail Review</p>`;
      assert.equal(ergebnis.html, erwartet);
      assert.equal(ergebnis.ausgabe, erwartet);
      assert.equal(ergebnis.text, "One\nTwo\nThree\n\n-- \nAnna Beispiel\nNanomail Review");
      await page.locator('input[name="an"]').fill("anna@example.org");
      await page.locator('input[name="betreff"]').fill("Testbetreff");
      await page.click("#senden-knopf");
      await page.waitForFunction(() => window.testAufrufe.some((aufruf) => aufruf.command === "mail_senden"));
      const aufruf = await page.evaluate(() => window.testAufrufe.find((eintrag) => eintrag.command === "mail_senden"));
      assert.equal(aufruf.args.formular.text, ergebnis.text);
      assert.equal(aufruf.args.formular.html, ergebnis.ausgabe);
    }
    await page.goto(base + "/verfassen.html");
    await page.waitForSelector("#signatur-block");
    await page.locator("#verfassen-editor").focus();
    await page.keyboard.press("Control+Home");
    await page.keyboard.type("Alpha");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Beta");
    await page.keyboard.press("Enter");
    await page.keyboard.type("Gamma");
    await page.evaluate(() => {
      const editor = document.getElementById("verfassen-editor");
      const absaetze = [...editor.children].filter((kind) => kind.tagName === "P" && kind.id !== "signatur-block");
      const bereich = document.createRange();
      bereich.setStart(absaetze[0].firstChild, 0);
      bereich.setEnd(absaetze[1].firstChild, 4);
      const auswahl = getSelection();
      auswahl.removeAllRanges();
      auswahl.addRange(bereich);
    });
    await page.click('[data-befehl="insertUnorderedList"]');
    assert.equal(await page.locator("#verfassen-editor").evaluate((editor) => editor.innerHTML),
      '<ul><li>Alpha</li><li>Beta</li></ul><p>Gamma</p><p id="signatur-block">-- <br>Anna Beispiel<br>Nanomail Review</p>');
    const ungueltig = await page.evaluate(() => {
      const editor = document.createElement("div");
      editor.innerHTML = "<p><ul><li>One<br></li><li><span>Two<br>Three</span></li></ul></p><p>Nach</p>";
      return { html: editorHtml(editor), text: editorAlsText(editor) };
    });
    assert.equal(ungueltig.html, "<ul><li>One</li><li><span>Two<br>Three</span></li></ul><p>Nach</p>");
    assert.equal(ungueltig.text, "One\nTwo\nThree\n\nNach");
    const texte = ["Alpha\n\nBeta\nGamma", "\n\nAnfang", "A\n\n\nB", "A\n\n\n\nB", "A\n", "A\n\n", "<script>x</script>\n& Text", ""];
    for (const text of texte) {
      assert.equal(await page.evaluate(text => {
        const div = document.createElement("div");
        textAlsAbsaetze(div, text);
        return editorAlsText(div);
      }, text), text);
    }
    await page.goto(base + "/verfassen.html?entwurfId=1");
    await page.waitForFunction(() => document.getElementById("verfassen-editor").textContent.includes("Erster"));
    assert.equal(await page.evaluate(() => editorAlsText(document.getElementById("verfassen-editor"))), "Erster Absatz\n\nZweiter Absatz\nmit Zeilenumbruch");
    await page.click("#anhang-knopf");
    assert.equal(await page.evaluate(() => window.testDialog.defaultPath), "/home/review/Desktop");

    // Asymmetrische helle/dunkle und nahe am Umschaltpunkt liegende Farben.
    for (const [farbe, erwartet] of [["#ffff00", "rgb(0, 0, 0)"], ["#111133", "rgb(255, 255, 255)"], ["#777777", "rgb(0, 0, 0)"], ["#666666", "rgb(255, 255, 255)"]]) {
      await page.evaluate(f => document.documentElement.style.setProperty("--akzent", f), farbe);
      await page.waitForFunction(erwartet => getComputedStyle(document.getElementById("senden-knopf")).color === erwartet, erwartet);
    }
    await page.evaluate(() => {
      document.documentElement.style.setProperty("--akzent", "#777777");
      localStorage.setItem("nanomail-thema", "hell");
      window.dispatchEvent(new StorageEvent("storage", { key: "nanomail-thema" }));
    });
    await page.hover("#senden-knopf");
    await page.waitForFunction(() => getComputedStyle(document.getElementById("senden-knopf")).color === "rgb(255, 255, 255)");
    await page.mouse.move(0, 0);
    await page.waitForFunction(() => getComputedStyle(document.getElementById("senden-knopf")).color === "rgb(0, 0, 0)");
    // Transparenz wird gegen den Elternhintergrund komponiert, nicht als Schwarz gelesen.
    await page.evaluate(() => {
      const b = document.createElement("button"); b.id = "kontrast-test";
      b.style.background = "rgba(0,0,0,0.05)"; b.textContent = "Test";
      document.getElementById("verfassen-formular").append(b);
    });
    await page.waitForFunction(() => getComputedStyle(document.getElementById("kontrast-test")).color === "rgb(0, 0, 0)");
    await page.evaluate(() => localStorage.removeItem("nanomail-thema"));
    await page.goto(base + "/index.html");
    await page.click("#thema-knopf"); // system → dunkel
    await page.click("#thema-knopf"); // dunkel → hell
    assert.equal(await page.getAttribute("html", "data-thema"), "hell");
    await page.click("#thema-knopf"); // hell → omarchy
    await page.waitForFunction(() => document.documentElement.dataset.profil === "omarchy");
    assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue("--bg-editor").trim()), "#1a1b26");
    await page.evaluate(() => { window.testOmarchy.farben["--bg-editor"] = "#f0eedd"; window.testOmarchy.hell = true; window.dispatchEvent(new Event("focus")); });
    await page.waitForFunction(() => document.documentElement.dataset.thema === "hell");
    await page.evaluate(() => { window.testOmarchy = null; window.dispatchEvent(new Event("focus")); });
    await page.waitForFunction(() => !document.documentElement.style.getPropertyValue("--bg-editor"));
    assert.equal(await page.getAttribute("html", "data-omarchy"), "false");
    await page.click("#thema-knopf"); // omarchy → system
    assert.equal(await page.getAttribute("html", "data-profil"), "system");

    await page.evaluate(() => {
      const chip = terminChip(window.testTermin, new Date(window.testTermin.beginn * 1000));
      chip.id = "test-termin";
      document.getElementById("lesebereich").append(chip);
    });
    await page.click("#test-termin");
    assert.equal(await page.getAttribute("#termin-popover", "role"), "dialog");
    const box = await page.locator(".popover-beschreibung").boundingBox();
    await page.mouse.move(box.x + 12, box.y + 12);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width + 20, box.y + box.height - 12, { steps: 12 });
    await page.mouse.up();
    assert.ok(await page.locator("#termin-popover").isVisible());
    assert.ok((await page.evaluate(() => getSelection().toString())).length > 10);
    await page.evaluate(() => {
      const text = document.querySelector(".popover-beschreibung");
      const range = document.createRange(); range.selectNodeContents(text);
      getSelection().removeAllRanges(); getSelection().addRange(range);
      text.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      window.dispatchEvent(new Event("blur"));
    });
    assert.ok(await page.locator("#termin-popover").isVisible());
    assert.match(await page.evaluate(() => getSelection().toString()), /Notizen können markiert/);
    assert.equal(await page.locator("#termin-popover a").count(), 3);
    await page.keyboard.press("Escape");
    assert.ok(!(await page.locator("#termin-popover").isVisible()));
    assert.equal(await page.evaluate(() => document.activeElement.id), "test-termin");
    await page.keyboard.press("Enter");
    assert.ok(await page.locator("#termin-popover").isVisible());
    await page.click("#thema-knopf");
    assert.ok(!(await page.locator("#termin-popover").isVisible()));

    await page.goto(base + "/mail.html?mailId=1&kontoId=1");
    await page.waitForSelector("#mail-einladungen button");
    assert.equal(await page.locator("#mail-einladungen button").count(), 3);
    assert.equal(await page.getByRole("button", { name: "In Kalender übernehmen" }).count(), 1);
    assert.equal(await page.locator("#mail-einladungen a").count(), 3);
    assert.match(await page.locator("#mailfenster-text").textContent(), /Anna,\n\nbitte.*\nVielen/);
    page.once("dialog", d => d.accept());
    await page.getByRole("button", { name: "Zusagen", exact: true }).click();
    await page.waitForFunction(() => document.querySelector("#mail-einladungen [role=status]").textContent.includes("versendet"));
    assert.deepEqual(await page.evaluate(() => window.testAufrufe.find(a => a.command === "mail_einladung_antworten").args),
      { mailId: 1, kalenderIndex: 0, ereignisIndex: 0, zusage: true });
    assert.equal(await page.getAttribute("#mailfenster-html", "sandbox"), "allow-top-navigation-by-user-activation");
    await page.evaluate(() => einladungenAnzeigen(document.getElementById("mail-einladungen"), [{ ...window.testEinladung, antwortbar: false, methode: "CANCEL" }], 1));
    assert.equal(await page.locator("#mail-einladungen button").count(), 0);
    assert.match(await page.locator("#mail-einladungen").textContent(), /Terminabsage/);
    await page.evaluate(() => {
      const ziel = document.getElementById("mail-einladungen");
      ziel.replaceChildren();
      textMitLinks(ziel, '<img src=x onerror=alert(1)> javascript:alert(1) https://example.org/sicher');
    });
    assert.equal(await page.locator("#mail-einladungen img").count(), 0);
    assert.equal(await page.locator("#mail-einladungen a").count(), 1);
    assert.equal(await page.locator("#mail-einladungen a").getAttribute("href"), "https://example.org/sicher");
    // Nackte Links in bereits bereinigtem HTML-Mail klickbar machen.
    const htmlErgebnis = await page.evaluate(
      eingabe => htmlMitLinks(eingabe),
      "Hallo <b>Welt</b>: https://example.org/anmelden?token=abc123 " +
        '<a href="https://example.org/">fertig https://example.org/drin</a>' +
        " javascript:alert(1) &amp; Ende"
    );
    // Nackter Link wird zum Anker (öffnet wie alle Mail-Links im Browser).
    assert.ok(htmlErgebnis.includes(
      '<a href="https://example.org/anmelden?token=abc123" target="_top">https://example.org/anmelden?token=abc123</a>'
    ), htmlErgebnis);
    // Vorhandene Anker bleiben unverändert, Links darin werden nicht doppelt verlinkt.
    assert.ok(htmlErgebnis.includes('<a href="https://example.org/">fertig https://example.org/drin</a>'), htmlErgebnis);
    assert.ok(!htmlErgebnis.includes('href="https://example.org/drin"'), htmlErgebnis);
    // Kein HTTP(S)-Link: bleibt reiner Text; Entities überleben den Roundtrip.
    assert.ok(htmlErgebnis.includes(" javascript:alert(1) &amp; Ende"), htmlErgebnis);
    assert.deepEqual(errors, []);
  });

  test(`${name}: Verfassen-Tastatur und Betreff-Rückfrage`, async t => {
    const browser = await engine.launch();
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    const gesendet = () => page.evaluate(() => window.testAufrufe.filter(a => a.command === "mail_senden").length);
    await page.goto(base + "/verfassen.html");
    await page.waitForSelector("#signatur-block");
    // Enter in An springt weiter, ohne zu senden; Enter im Betreff geht in den Text.
    await page.locator('input[name="an"]').fill("anna@example.org");
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.name), "cc");
    await page.locator('input[name="betreff"]').focus();
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => document.activeElement.id), "verfassen-editor");
    assert.equal(await gesendet(), 0);
    // Strg+Enter ohne Betreff: Rückfrage, bei „Abbrechen“ wird nichts gesendet.
    let frage = "";
    page.once("dialog", d => { frage = d.message(); d.dismiss(); });
    await page.keyboard.press("Control+Enter");
    await page.waitForTimeout(200);
    assert.match(frage, /keinen Betreff/);
    assert.equal(await gesendet(), 0);
    // Mit Betreff sendet Strg+Enter.
    await page.locator('input[name="betreff"]').fill("Hallo");
    await page.locator("#verfassen-editor").focus();
    await page.keyboard.press("Control+Enter");
    await page.waitForFunction(() => window.testAufrufe.some(a => a.command === "mail_senden"));
    assert.deepEqual(errors, []);
  });
}
