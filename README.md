# Censo — prueba Playwright (clicks en consola)

Herramienta mínima para **localizar en la terminal** dónde pinchas en el mapa del censo (`clientX` / `clientY` en viewport) y qué elemento es (tag, id, class). Con eso definimos **selectores** y **rectángulos `clip`** para capturas.

## Requisitos

- Node.js 18+

**Entrega a cliente / soporte:** revisar **[ENTREGA-CLIENTE.md](./ENTREGA-CLIENTE.md)** (Chromium, GitHub Actions, estructura del repo).

**Servidor de la oficina (mini PC «droppy»):** cómo está montado y cómo actualizarlo, en **[DESPLIEGUE-DROPPY.md](./DESPLIEGUE-DROPPY.md)**.

## Instalación (una vez)

```bash
cd censo-playwright
npm install
npx playwright install chromium
```

## Prueba de scroll (trackpad vs script)

Si el lote se queda en la misma parcela, graba cómo reacciona el visor a **tu** scroll:

```bash
npm run probe:scroll
```

1. Carga la URL del municipio.
2. Se abre el **Inspector de Playwright** (`page.pause`): pulsa **Resume ▶** cuando quieras, o déjalo abierto mientras pruebas.
3. Pon el cursor sobre el **listado** y desplázate con el **trackpad**.
4. En la **terminal** salen líneas `[WHEEL]` con deltas del trackpad, clases del elemento bajo el cursor y `center_scrollTop` / `vscroll_body_h`.

Copia unas cuantas líneas y/o indica si `center_scrollTop` se queda en 0 mientras baja el listado (así sabremos si hay que enganchar otro nodo).

Si no aparece el Inspector: `PWDEBUG=1 npm run probe:scroll`

Sin inspector (solo logs en terminal): `SCROLL_PROBE_NO_PAUSE=1 npm run probe:scroll`

## Uso (clics)

```bash
npm run probe
```

O con otra URL (hash incluido entre comillas en zsh/bash):

```bash
npm run probe -- "https://censo.gestiondelamianto.com/#/city:37CB4017"
```

Variable de entorno:

```bash
CENSO_URL="https://..." npm run probe
```

- Se abre **Chromium visible** (1280×800).
- Cada **clic** imprime un bloque en la **consola del terminal** (no en DevTools del navegador).
- **Cierra la ventana del navegador** o **Ctrl+C** en la terminal para terminar (el script queda esperando mientras el navegador siga abierto).

## Qué enviar para la primera versión del script

1. Secuencia de clics que haces (buscador → fila → etc.) y los **bloques `[CLICK #n]`** que salgan.
2. Si ya sabes el **rectángulo del mapa solo**: clica **esquina superior izquierda** y **esquina inferior derecha** del área que quieres capturar y pasa esos dos `clientX/clientY` (asumimos mismo tamaño de ventana que en la prueba).

## Captura por lote (`capture-batch.mjs`)

Misma ventana **1280×800** y recorte `map-clip.mjs` (preferido o completo).

```bash
npm run capture -- "https://censo.gestiondelamianto.com/#/city:37CB4017" --refs "6460002QC3066S0001XQ,5763621QC3056S0001EB"
```

Archivo (una ref por línea):

```bash
npm run capture -- --refs-file ./refs.txt --out ./out
```

Opciones útiles:

| Flag | Descripción |
|------|-------------|
| `--clip full` | Captura `CLIP_MAP_FULL` en lugar del recorte interior |
| `--zoom-clicks 6` | Veces que se pulsa «+» tras abrir controles (default **5**; solo **primera ref. encontrada**) |
| `--no-zoom` | Sin zoom (ni siquiera en la primera parcela localizada) |
| `--headless` | Sin ventana (más frágil si hay login manual) |
| `--step-ms 600` | Más pausa entre pasos |

Salida: PNG por ref en `--out` (default `./out`) y `manifest.json`.

### Cómo localiza cada parcela (visor nuevo, dic. 2026)

El censo cambió a una app React sin Webix: ya no se puede leer la tabla en memoria. El script
(`lib/captureJob.mjs`) hace lo mismo que un usuario:

1. **Buscar** → escribe la referencia → espera ~0,8 s (el buscador aplica el texto con retardo) → **Aceptar**.
2. El visor selecciona la fila y centra el mapa en la parcela: ese punto se guarda como `gps` (KML y ubicación en la webapp).
   Los datos del KML (dirección, uso, titularidad, año, peligrosidad) se leen de la fila seleccionada.
3. Encuadra la parcela con `fitBounds` sobre su polígono resaltado (zoom máx. 19). Si no hay polígono, zoom fijo `14 + --zoom-clicks` (por defecto 19).
4. Oculta los controles de Google Maps y captura el rectángulo del mapa (se mide en pantalla; `--clip full` incluye la franja de atribuciones).

Si la referencia completa no aparece (2 intentos), prueba con la parcela (14 primeros caracteres). Si tampoco, queda como error en `manifest.json`.

`map-clip.mjs` (coordenadas fijas del visor antiguo) ya no se usa.

## App de escritorio

Interfaz con formulario: pegas **referencias (una por línea)**, **nivel zoom** y se genera un **ZIP** con los PNG + `manifest.json`.

### macOS / desarrollo desde consola

```bash
cd censo-playwright
npm install
npx playwright install chromium
npm run app
```

1. Ajusta la **URL del visor** si cambia de municipio.
2. Pega las refs en el cuadro de texto.
3. Opcional: **Nivel zoom** (por defecto 5; solo en la primera referencia que se localice en el censo).
4. Pulsa **Generar ZIP** y elige dónde guardar el archivo.
5. Se abre **Chromium (Playwright)** para el proceso; al terminar se abre la carpeta del ZIP.

Hace falta **Node**, dependencias instaladas y **`npx playwright install chromium`** al menos una vez en esa máquina.

### Windows — instalador .exe para técnicos

**No uses `npm run dist` desde Mac** para esto: el target es Windows y hay que compilar en **Windows** o con **GitHub Actions** (ver abajo).

Generar el instalador **NSIS** (`CensoCapturas-Setup-<versión>.exe`):

```powershell
cd censo-playwright
npm install
npm run dist:win
```

El `.exe` queda en `release\`. Instrucciones completas (GitHub Actions si no tienes Windows, Chromium en el PC del técnico, versión): **[RELEASE-WINDOWS.md](./RELEASE-WINDOWS.md)**.

También puedes disparar el workflow **Censo capturas — Windows (.exe)** en GitHub Actions (carpeta `.github/workflows/` del repo).

## Notas

- `clientX` / `clientY` son respecto al **viewport** de la página (coinciden con el sistema que usa Playwright para `clip` si capturas el viewport).
- Si cambias el tamaño de la ventana manualmente, las coordenadas cambian; para repetibilidad usa viewport fijo o no redimensiones.
