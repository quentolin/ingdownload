// ==UserScript==
// @name        Download documents from postbox - ing.de (angepasst)
// @namespace   https://github.com/ja-ka/violentmonkey
// @match       https://banking.ing.de/app/postbox/postbox*
// @match       https://banking.ing.de/app/postbox/postbox_archiv*
// @grant       GM_getValue
// @grant       GM_setValue
// @require     https://cdn.jsdelivr.net/npm/jquery@3/dist/jquery.min.js
// @require     https://cdn.jsdelivr.net/combine/npm/@violentmonkey/dom@1,npm/@violentmonkey/ui@0.5
// @version     1.9
// @author      Jascha Kanngießer
// @description Places a button "Alle herunterladen" next to "Alle archivieren" and downloads all documents visible on the page.
// @icon        https://www.ing.de/favicon-32x32.png
// @run-at      document-end
// @supportURL  https://github.com/ja-ka/violentmonkey
// @homepageURL https://github.com/ja-ka/violentmonkey
// ==/UserScript==

// Geändert gegenüber 1.8 (Original von Jascha Kanngießer, Apache-2.0):
// nur sichtbare Zeilen, Rückfrage vor dem Start, ZIP-Download,
// Erkennung von Anmeldeseiten und Fehlern.

(function () {
  $(document).ready(function () {
    const NAME = "Alle herunterladen";

    const PARALLEL_DOWNLOADS = 3; // nur im ZIP-Modus; bei Problemen auf 1 setzen
    const MAX_ERRORS_IN_A_ROW = 3; // danach ist man vermutlich abgemeldet

    const fetchDocument = async (url) => {
      const res = await fetch(url, { credentials: "include" });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = new Uint8Array(await (await res.blob()).arrayBuffer());
      const isPdf = String.fromCharCode(...data.subarray(0, 4)) === "%PDF";
      const type = res.headers.get("content-type") || "";
      // Nach dem Abmelden kommt eine Webseite statt des Dokuments zurück
      if (!isPdf && type.includes("text/html")) throw new Error("Webseite statt Dokument erhalten");
      return data;
    };

    const saveFile = (parts, name, type) => {
      const blobUrl = URL.createObjectURL(new Blob(parts, { type }));
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 60000);
    };

    const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
      for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
      return n >>> 0;
    });

    const crc32 = (data) => {
      let c = 0xffffffff;
      for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
      return (c ^ 0xffffffff) >>> 0;
    };

    // Baut eine unkomprimierte ZIP-Datei (PDFs lassen sich ohnehin kaum komprimieren)
    const buildZip = (files) => {
      const now = new Date();
      const time = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
      const date = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
      const record = (...fields) => {
        const bytes = [];
        for (const [value, size] of fields) {
          for (let i = 0; i < size; i++) bytes.push((value >>> (8 * i)) & 0xff);
        }
        return new Uint8Array(bytes);
      };
      const parts = [];
      const directory = [];
      let offset = 0;

      for (const { name, data } of files) {
        const nameBytes = new TextEncoder().encode(name);
        // Version, Flag "UTF-8", Methode, Zeit, Datum, CRC, Größen, Namenslänge, Extra
        const common = [[20, 2], [0x0800, 2], [0, 2], [time, 2], [date, 2],
          [crc32(data), 4], [data.length, 4], [data.length, 4], [nameBytes.length, 2], [0, 2]];
        const local = record([0x04034b50, 4], ...common);
        parts.push(local, nameBytes, data);
        directory.push(record([0x02014b50, 4], [20, 2], ...common,
          [0, 2], [0, 2], [0, 2], [0, 4], [offset, 4]), nameBytes);
        offset += local.length + nameBytes.length + data.length;
      }

      const directorySize = directory.reduce((sum, p) => sum + p.length, 0);
      const end = record([0x06054b50, 4], [0, 2], [0, 2], [files.length, 2], [files.length, 2],
        [directorySize, 4], [offset, 4], [0, 2]);
      return [...parts, ...directory, end];
    };

    // Gleiche Namen würden sich in der ZIP-Datei gegenseitig überschreiben
    const makeUnique = (name, used) => {
      const dot = name.lastIndexOf(".");
      const base = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      let candidate = name;
      for (let i = 2; used.has(candidate.toLowerCase()); i++) candidate = `${base} (${i})${ext}`;
      used.add(candidate.toLowerCase());
      return candidate;
    };

    // Per Filter ausgeblendete Zeilen stehen evtl. noch im Seitenquelltext
    const isShown = (row) =>
      [row, ...row.children].some((el) =>
        el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden");

    let abort = false;
    let loading = false;
    const FILENAME_TEMPLATE_KEY = "FILENAME_TEMPLATE";
    const USE_ORIGINAL_FILENAME_KEY = "USE_ORIGINAL_FILENAME";
    let filenameTemplate = GM_getValue(FILENAME_TEMPLATE_KEY, "DD.MM.YYYY_ART_BETREFF");
    let useOriginalFilename = GM_getValue(USE_ORIGINAL_FILENAME_KEY, false);

    const SAVE_AS_ZIP_KEY = "SAVE_AS_ZIP";
    let saveAsZip = GM_getValue(SAVE_AS_ZIP_KEY, true);

    const addButton = (name, onClick) => {
      $('.account-filters').after(VM.createElement("button", {
        className: "content-header__button gap-left-1",
        style: {
          borderRadius: "6px",
          fontSize: "14px",
          fontSize: ".875rem",
          lineHeight: "20px",
          padding: "7px 14px 6px",
          margin: "0px",
          marginBottom: "25px",
          marginRight: "10px"
        },
        onClick
      }, name));
    }

    const addCheckbox = (label, checked, onChange) => {
      const container = VM.createElement("div", {
        style: {
          marginBottom: "15px",
          marginRight: "10px",
          display: "inline-flex",
          alignItems: "center",
          gap: "8px"
        }
      });

      const checkbox = VM.createElement("input", {
        type: "checkbox",
        checked: checked,
        style: {
          cursor: "pointer"
        },
        onChange: (e) => onChange(e.target.checked)
      });

      const labelElement = VM.createElement("label", {
        style: {
          cursor: "pointer",
          fontSize: "14px",
          userSelect: "none"
        },
        onClick: () => {
          checkbox.checked = !checkbox.checked;
          onChange(checkbox.checked);
        }
      }, label);

      container.appendChild(checkbox);
      container.appendChild(labelElement);
      $('.account-filters').after(container);
    }

    addCheckbox("Original-Dateinamen verwenden", useOriginalFilename, (checked) => {
      useOriginalFilename = checked;
      GM_setValue(USE_ORIGINAL_FILENAME_KEY, checked);
    });

    addCheckbox("Als eine ZIP-Datei speichern", saveAsZip, (checked) => {
      saveAsZip = checked;
      GM_setValue(SAVE_AS_ZIP_KEY, checked);
    });

    addButton("Dateinamen ändern", async function(event) {
      event.preventDefault()
      const newFilenameTemplate = prompt("Bitte gib ein Dateiname-Template ein:", filenameTemplate);

      if (newFilenameTemplate === null) {
        return;
      }

      if (!['DD', 'MM', 'YYYY', 'ART', 'BETREFF'].every((curr) => {
        return newFilenameTemplate.includes(curr);
      })) {
        alert('Bitte gib ein Template nach folgendem Muster ein: DD.MM.YYYY_ART_BETREFF');
        return;
      }

      GM_setValue(FILENAME_TEMPLATE_KEY, newFilenameTemplate);
      filenameTemplate = newFilenameTemplate;
    });

    addButton(NAME, async function(event) {
      event.preventDefault()
      if (loading) {
        abort = true;
        return;
      }

      loading = true;
      const button = this;

      try {
        const allRows = $('.ibbr-table-body div.ibbr-table-row').get();
        const shownRows = allRows.filter(isShown);

        const downloads = shownRows
          .filter((row) => $(row).find('a:contains(Download)').length > 0)
          .map((row) => {
            const cells = $(row).find('> span.ibbr-table-cell:not(:last)').get()
              .map((cell) => $(cell).text().trim());
            const nameSegments = cells.map((text) => text.replace(/[^A-Za-z0-9ÄÖÜäöüß]/g, '_'));

            const url = "https://banking.ing.de/app/postbox" + $(row).find('a:contains(Download)').first().attr('href').substring(1);

            let name;
            if (useOriginalFilename) {
              // Extract original filename from URL
              const urlParts = url.split('/');
              name = decodeURIComponent(urlParts[urlParts.length - 1]);
            } else {
              const [day, month, year] = nameSegments[2].split('_');
              name = `${filenameTemplate
                .replace('DD', day)
                .replace('MM', month)
                .replace('YYYY', year)
                .replace('ART', nameSegments[0])
                .replace('BETREFF', nameSegments[1])}.pdf`;
            }
            name = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_');

            return { url, name, label: cells.join(" | ").replace(/\s+/g, " ") };
          });

        if (downloads.length === 0) {
          alert("Keine sichtbaren Dokumente gefunden.");
          return;
        }

        const preview = downloads.slice(0, 10).map((d) => d.label).join("\n");
        const more = downloads.length > 10 ? `\n… und ${downloads.length - 10} weitere` : "";
        const hidden = allRows.length - shownRows.length;
        if (!confirm(`${downloads.length} Dokumente herunterladen?\n(${hidden} ausgeblendete Zeilen werden übersprungen)\n\n${preview}${more}`)) {
          return;
        }

        const zip = saveAsZip; // Häkchen während des Laufs nicht mehr beachten
        const used = new Set();
        const files = [];
        const failed = [];
        let next = 0;
        let done = 0;
        let errorsInARow = 0;

        const worker = async () => {
          while (!abort && next < downloads.length && errorsInARow < MAX_ERRORS_IN_A_ROW) {
            const index = next++;
            const d = downloads[index];
            try {
              const data = await fetchDocument(d.url);
              errorsInARow = 0;
              done += 1;
              if (zip) {
                files[index] = { name: d.name, data };
              } else {
                saveFile([data], d.name, "application/pdf");
                await new Promise((r) => setTimeout(r, 200));
              }
            } catch (err) {
              errorsInARow += 1;
              failed.push(`${d.label} (${err.message})`);
            }
            button.textContent = `${done} / ${downloads.length} geladen (erneut klicken um abzubrechen)`;
          }
        };

        await Promise.all(Array.from({ length: zip ? PARALLEL_DOWNLOADS : 1 }, worker));

        const complete = done === downloads.length;

        if (zip && done > 0) {
          const ordered = files.filter(Boolean)
            .map((f) => ({ name: makeUnique(f.name, used), data: f.data }));
          const stamp = new Date().toLocaleString("sv-SE").slice(0, 16).replace(" ", "_").replace(":", "");
          saveFile(buildZip(ordered), `ING_Postbox_${stamp}${complete ? "" : "_unvollstaendig"}.zip`, "application/zip");
        }

        if (!complete) {
          const reason = errorsInARow >= MAX_ERRORS_IN_A_ROW
            ? "Mehrere Fehler hintereinander. Vermutlich wurdest du abgemeldet."
            : abort ? "Abgebrochen." : "Einige Dokumente sind fehlgeschlagen.";
          alert(`${reason}\n${done} von ${downloads.length} geladen.\n\n${failed.slice(0, 10).join("\n")}`);
        }
      } catch (err) {
        alert(`Es ist ein Fehler aufgetreten: ${err.message}`);
      } finally {
        abort = false;
        loading = false;
        button.textContent = NAME;
      }
    });
  })
})();
