/**
 * Núcleo de capturas (CLI y app Electron).
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { buildUbicacionesKml } from "./kmlOutput.mjs";

export const VIEWPORT = { width: 1280, height: 800 };

/** Nombre fijo: la webapp lo ignora al importar el ZIP (solo lee lo listado en manifest.json). */
export const KML_FILENAME = "ubicaciones.kml";

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function safeFilename(ref) {
  return ref.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/**
 * Visor del censo (versión React, dic. 2026): ya no hay Webix ni tabla en memoria.
 * Se maneja como un usuario: «Buscar» → referencia → «Aceptar». La app selecciona la fila,
 * centra el mapa en la parcela (panTo/setCenter) y la resalta con un polígono de borde grueso.
 *
 * Este script se inyecta ANTES de que cargue el JS de la página y parchea los prototipos de
 * Google Maps para:
 *   - guardar la instancia del mapa en `window.__gdaMap`,
 *   - guardar el último punto al que la app centra el mapa (`window.__gdaPan`): es el punto de
 *     la parcela y es lo que se usa como `gps` (KML / ubicación en la webapp),
 *   - llevar la cuenta de los polígonos visibles (`window.__gdaPolys`) para encuadrar la parcela.
 */
function mapInterceptorScript() {
  window.__gdaMap = null;
  window.__gdaPan = null;
  window.__gdaPolys = new Set();
  const tick = setInterval(() => {
    const g = window.google?.maps;
    if (!g?.Map?.prototype || !g?.Polygon?.prototype) return;
    clearInterval(tick);
    if (g.Map.prototype.__gdaPatched) return;
    g.Map.prototype.__gdaPatched = true;
    for (const fn of ["panTo", "setCenter"]) {
      const orig = g.Map.prototype[fn];
      g.Map.prototype[fn] = function (...args) {
        window.__gdaMap = this;
        try {
          const ll = args[0];
          const lat = typeof ll?.lat === "function" ? ll.lat() : ll?.lat;
          const lng = typeof ll?.lng === "function" ? ll.lng() : ll?.lng;
          if (Number.isFinite(lat) && Number.isFinite(lng)) {
            window.__gdaPan = { lat, lng, t: Date.now(), internal: !!window.__gdaInternal };
          }
        } catch {
          /* no bloquear al visor */
        }
        return orig.apply(this, args);
      };
    }
    const origSetMap = g.Polygon.prototype.setMap;
    g.Polygon.prototype.setMap = function (m) {
      if (m) window.__gdaPolys.add(this);
      else window.__gdaPolys.delete(this);
      return origSetMap.call(this, m);
    };
  }, 20);
  setTimeout(() => clearInterval(tick), 120000);
}

function normRef(s) {
  return String(s || "")
    .replace(/\(\d+\)\s*$/, "")
    .replace(/\s/g, "")
    .toUpperCase();
}

function refsMatch(a, b) {
  const x = normRef(a);
  const y = normRef(b);
  return !!x && !!y && (x === y || x.startsWith(y) || y.startsWith(x));
}

/** Espera a que el visor haya pintado la tabla de inmuebles y el mapa. */
async function waitForViewer(page) {
  await page.locator('[role="row"][aria-rowindex]').first().waitFor({ timeout: 90000 });
  await page.waitForFunction(() => !!window.__gdaMap && !!document.querySelector(".gm-style"), null, {
    timeout: 60000,
  });
  // Margen para que el visor termine de enganchar sus manejadores (buscar demasiado pronto falla en silencio).
  await sleep(1500);
}

/** Cierra el diálogo «Buscar» si quedó abierto. */
async function closeDialogs(page) {
  for (let i = 0; i < 2; i++) {
    if ((await page.locator('[role="dialog"]').count()) === 0) return;
    await page.keyboard.press("Escape");
    await sleep(250);
  }
}

/** Lee la fila seleccionada como objeto {cabecera: texto}. */
async function readSelectedRow(page) {
  return page.evaluate(() => {
    const header = document.querySelector('[role="row"]:not([aria-rowindex])');
    const heads = header
      ? [...header.querySelectorAll('[role="columnheader"]')].map((h) => h.innerText.trim())
      : [];
    const row = document.querySelector('[role="row"][aria-selected="true"]');
    if (!row) return null;
    const cells = [...row.querySelectorAll('[role="cell"]')].map((c) => c.innerText.trim());
    const out = {};
    cells.forEach((v, i) => {
      out[heads[i] || `col${i}`] = v;
    });
    out.__ref = (cells[0] || "").split("\n")[0].trim();
    return out;
  });
}

/**
 * Una búsqueda en el visor. Devuelve la fila seleccionada y el punto de la parcela, o null
 * si la búsqueda no movió el mapa a una fila con esa referencia.
 */
async function searchOnce(page, query) {
  await closeDialogs(page);
  const startedAt = Date.now();
  await page.getByText("Buscar", { exact: true }).first().click();
  const input = page.getByLabel("Texto a buscar");
  await input.waitFor({ timeout: 10000 });
  await input.fill(query);
  // El buscador aplica el texto con retardo: pulsar «Aceptar» al instante busca el texto anterior.
  await sleep(800);
  await page.getByRole("button", { name: "Aceptar" }).click();

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    await sleep(250);
    const pan = await page.evaluate(() => window.__gdaPan);
    if (!pan || pan.internal || pan.t < startedAt) continue;
    const row = await readSelectedRow(page);
    if (row && refsMatch(row.__ref, query)) {
      return { row, gps: { lat: pan.lat, lng: pan.lng } };
    }
  }
  await closeDialogs(page);
  return null;
}

function parseCensoNumber(v) {
  const n = Number(String(v ?? "").replace(/\./g, "").replace(",", "."));
  return Number.isFinite(n) ? n : null;
}

/**
 * Busca la referencia en el visor y la deja seleccionada (mapa centrado en la parcela).
 * Prueba la referencia completa (2 intentos) y, si no aparece, la parcela (14 primeros caracteres).
 * Devuelve los datos de la parcela (incluido su punto `gps`) o null si no existe en el censo.
 */
async function selectParcelByRef(page, ref) {
  const refClean = normRef(ref);
  const queries = [refClean, refClean];
  if (refClean.length > 14) queries.push(refClean.slice(0, 14));

  for (const q of queries) {
    const hit = await searchOnce(page, q);
    if (!hit) continue;
    const r = hit.row;
    return {
      refCenso: r.__ref || null,
      gps: hit.gps,
      censo: {
        name: r["Nombre Propio"] || "",
        address: r["Dirección"] || "",
        usage: r["Uso Inmueble"] || "",
        owenerLabel: r["Titularidad"] || "",
        buildYear: parseInt(r["Año Construcción"], 10) || 0,
        dl: parseCensoNumber(r["Peligrosidad"]),
      },
    };
  }
  return null;
}

/** Espera a que el mapa quede quieto y con las teselas cargadas (máx. `ms`). */
async function waitMapIdle(page, ms = 6000) {
  await page
    .evaluate(
      (timeout) =>
        new Promise((resolve) => {
          const map = window.__gdaMap;
          if (!map || !window.google?.maps?.event) return resolve(false);
          const t = setTimeout(() => resolve(false), timeout);
          // «idle» = cámara quieta; «tilesloaded» = imágenes cargadas (si aún faltaba alguna).
          window.google.maps.event.addListenerOnce(map, "idle", () => {
            const t2 = setTimeout(() => {
              clearTimeout(t);
              resolve(true);
            }, 2500);
            window.google.maps.event.addListenerOnce(map, "tilesloaded", () => {
              clearTimeout(t2);
              clearTimeout(t);
              resolve(true);
            });
          });
        }),
      ms,
    )
    .catch(() => false);
  await sleep(700);
}

/**
 * Encuadra la parcela seleccionada: el visor la resalta con el polígono de borde más grueso
 * (y si no, se usa el polígono que contiene el punto). Sin polígono → zoom fijo `fallbackZoom`.
 */
async function fitParcel(page, gps, fallbackZoom, onLog) {
  const how = await page.evaluate(
    ({ pt, zoom }) => {
      const map = window.__gdaMap;
      const g = window.google?.maps;
      if (!map || !g) return "sin-mapa";
      const polys = [...(window.__gdaPolys || [])];
      const weight = (p) => Number(p.get("strokeWeight")) || 0;
      const maxW = polys.reduce((m, p) => Math.max(m, weight(p)), 0);
      let target = polys.filter((p) => weight(p) === maxW && maxW > 1);
      if (target.length !== 1 && pt && g.geometry?.poly) {
        const ll = new g.LatLng(pt.lat, pt.lng);
        target = polys.filter((p) => {
          try {
            return g.geometry.poly.containsLocation(ll, p);
          } catch {
            return false;
          }
        });
      }
      window.__gdaInternal = true;
      try {
        if (target.length >= 1) {
          const b = new g.LatLngBounds();
          for (const p of target.slice(0, 1)) p.getPath().forEach((v) => b.extend(v));
          map.fitBounds(b, 80);
          if (map.getZoom() > 19) map.setZoom(19);
          return "parcela";
        }
        if (pt) map.setCenter(pt);
        map.setZoom(zoom);
        return "zoom-fijo";
      } finally {
        window.__gdaInternal = false;
      }
    },
    { pt: gps, zoom: fallbackZoom },
  );
  if (how === "parcela") onLog("  Zoom ajustado a la parcela");
  else if (how === "zoom-fijo") onLog(`  Sin polígono de la parcela: zoom fijo ${fallbackZoom}`);
  return how;
}

/** Quita los controles de Google Maps (Mapa/Satélite, pantalla completa…) para la captura. */
async function hideMapControls(page) {
  await page.evaluate(() => window.__gdaMap?.setOptions?.({ disableDefaultUI: true, keyboardShortcuts: false }));
}

/**
 * Rectángulo del mapa en pantalla. `full` = el mapa entero; `pref` = sin la franja inferior
 * (logo de Google y atribuciones).
 */
async function mapClipRect(page, mode) {
  const box = await page.locator(".gm-style").first().boundingBox();
  if (!box) throw new Error("No se encuentra el mapa del visor en la página.");
  const x = Math.round(box.x);
  const y = Math.round(box.y);
  const width = Math.floor(box.width);
  const height = Math.floor(box.height) - (mode === "full" ? 0 : 26);
  return { x, y, width, height };
}

/**
 * @param {object} options
 * @param {(msg: string) => void} [options.onLog]
 * @param {(i: number, total: number, ref: string) => void} [options.onProgress]
 */
export async function runCaptureJob(options) {
  const {
    url,
    refs: refsInput,
    outDir: outDirRaw,
    clip = "pref",
    zoomClicks = 5,
    noZoom = false,
    headless = false,
    onLog = () => {},
    onProgress = () => {},
  } = options;

  const refs = [...new Set((refsInput || []).map((r) => String(r).trim()).filter(Boolean))];
  if (refs.length === 0) throw new Error("No hay referencias catastrales.");

  const outDir = resolve(outDirRaw);
  /** Zoom si no se encuentra el polígono de la parcela (el visor abre en 16; 5 «clics» → 19). */
  const fallbackZoom = Math.min(19, 14 + Math.max(0, Number(zoomClicks) || 0));

  await mkdir(outDir, { recursive: true });

  onLog(`URL: ${url}`);
  onLog(`Referencias: ${refs.length}`);
  onLog(`Carpeta temporal: ${outDir}`);

  const browser = await chromium.launch({ headless, slowMo: 0 });
  const context = await browser.newContext({ viewport: VIEWPORT, locale: "es-ES" });
  const page = await context.newPage();

  // Inyectar interceptor ANTES de que cargue cualquier JS de la página: así se captura la
  // instancia del mapa cuando el visor lo centra al arrancar.
  await page.addInitScript(mapInterceptorScript);

  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 120000 });
    await waitForViewer(page);
    await hideMapControls(page);
  } catch (e) {
    await browser.close();
    throw new Error(`No se pudo cargar el visor del censo: ${e.message}`);
  }

  const clipRect = await mapClipRect(page, clip);
  const manifest = { url, viewport: VIEWPORT, clip: clipRect, items: [] };
  /** Puntos para el KML; también se guardan en el manifest para que la webapp los importe. */
  const ubicaciones = [];

  for (let i = 0; i < refs.length; i++) {
    const ref = refs[i];
    const file = `${safeFilename(ref)}.png`;
    const pngPath = join(outDir, file);

    onProgress(i + 1, refs.length, ref);
    onLog(`[${i + 1}/${refs.length}] ${ref}`);

    try {
      const found = await selectParcelByRef(page, ref);
      if (!found) {
        throw new Error(`Referencia no encontrada en el censo: "${ref}"`);
      }
      if (found.gps) {
        ubicaciones.push({ ref, gps: found.gps, censo: found.censo });
      } else {
        onLog("  Sin punto GPS en el censo (no entra en el KML)");
      }

      // Dejar que el visor termine su propio desplazamiento y resalte la parcela.
      await waitMapIdle(page, 3000);

      if (!noZoom) {
        await fitParcel(page, found.gps, fallbackZoom, onLog);
        await waitMapIdle(page, 6000);
      }

      await page.screenshot({ path: pngPath, clip: clipRect });
      onLog(`  OK → ${file}`);
      manifest.items.push({ ref, file, gps: found.gps ?? null });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      onLog(`  ERROR: ${msg}`);
      manifest.items.push({ ref, file: null, error: msg });
    }
  }

  const manifestPath = join(outDir, "manifest.json");
  await writeFile(manifestPath, JSON.stringify(manifest, null, 2), "utf8");
  onLog(`Manifest: manifest.json`);

  const kml = buildUbicacionesKml(ubicaciones, "Ubicaciones de inmuebles");
  if (kml) {
    await writeFile(join(outDir, KML_FILENAME), kml, "utf8");
    onLog(`Ubicaciones para Google Maps: ${KML_FILENAME} (${ubicaciones.length} con punto)`);
  } else {
    onLog("Ninguna parcela traía punto GPS: no se genera el KML de ubicaciones.");
  }

  await browser.close();

  return { manifestPath, outDir, manifest };
}
