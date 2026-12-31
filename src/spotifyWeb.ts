import { execFile } from 'child_process';
import { BrowserWindow, session, shell } from 'electron';
import { getResourcePath } from './resourcePaths';

// Spotify sin API oficial (sin Client ID / Secret): usa el reproductor web en
// una ventana persistente de ALYA para guardar favoritos y buscar el ID exacto
// de una canción antes de abrirla en Spotify Desktop o en el navegador real.

const PARTITION = 'persist:alya-spotify-web';
const LOAD_TIMEOUT_MS = 25000;
const WAIT_HIDDEN_MS = 9000;
const WAIT_VISIBLE_MS = 15000;
const PLAY_WAIT_MS = 7000;

export type SpotifySaveStatus =
    | 'saved'
    | 'already'
    | 'login'
    | 'no_match'
    | 'not_loaded'
    | 'unconfirmed'
    | 'error';

export type SpotifyPlayStatus =
    | 'playing_desktop'
    | 'opened_web'
    | 'opened_search'
    | 'error';

export interface SpotifyCandidate {
    title: string;
    artist: string;
}

export interface SpotifySaveResult {
    status: SpotifySaveStatus;
    title?: string;
    artist?: string;
    candidates?: SpotifyCandidate[];
    message: string;
}

export interface SpotifyPlayResult {
    status: SpotifyPlayStatus;
    title?: string;
    artist?: string;
    message: string;
}

let spotifyWindow: BrowserWindow | null = null;
let busy = false;
let spotifyDesktopCached: boolean | null = null;

function hasSpotifyDesktop(): Promise<boolean> {
    if (spotifyDesktopCached !== null) return Promise.resolve(spotifyDesktopCached);
    if (process.platform !== 'win32') {
        spotifyDesktopCached = false;
        return Promise.resolve(false);
    }
    return new Promise((resolve) => {
        execFile('reg', ['query', 'HKCR\\spotify'], { windowsHide: true, timeout: 3000 }, (err) => {
            spotifyDesktopCached = !err;
            resolve(spotifyDesktopCached);
        });
    });
}

// --- Presentarse ante Spotify como un Chrome de escritorio actual ---
// El navegador que trae Electron se identifica como
// "... alya/1.0.7 Chrome/126... Electron/31...", y con eso Spotify NO
// entrega su reproductor de escritorio: manda la versión para celulares
// ("Mobile Web Player"), que tiene otra estructura y otra forma de buscar.
// Por eso esta ventana se presenta como un Chrome normal y reciente, en
// los tres lugares donde una página puede mirarlo: el texto de
// identificación, las cabeceras que viajan con cada pedido, y lo que ve
// el código de la página.
//
// Si algún día Spotify vuelve a mandar la versión móvil, lo primero a
// probar es subir este número (la versión de Chrome que esté vigente).
const MIN_CHROME_MAJOR = 152;

function desktopChrome(): { major: string; userAgent: string } {
    const real = parseInt((process.versions.chrome ?? '0').split('.')[0], 10) || 0;
    const major = String(Math.max(real, MIN_CHROME_MAJOR));
    return {
        major,
        userAgent: `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`,
    };
}

async function applyDesktopIdentity(win: BrowserWindow): Promise<void> {
    const { major, userAgent } = desktopChrome();
    win.webContents.setUserAgent(userAgent);

    // Lo anterior solo cambia el texto. Para que también cambien las
    // cabeceras "sec-ch-ua" y navigator.userAgentData hay que pedírselo al
    // motor del navegador por su canal de depuración.
    try {
        const dbg = win.webContents.debugger;
        if (!dbg.isAttached()) dbg.attach('1.3');
        const command = dbg.sendCommand('Emulation.setUserAgentOverride', {
            userAgent,
            platform: 'Win32',
            userAgentMetadata: {
                brands: [
                    { brand: 'Chromium', version: major },
                    { brand: 'Google Chrome', version: major },
                    { brand: 'Not?A_Brand', version: '24' },
                ],
                fullVersionList: [
                    { brand: 'Chromium', version: `${major}.0.0.0` },
                    { brand: 'Google Chrome', version: `${major}.0.0.0` },
                    { brand: 'Not?A_Brand', version: '24.0.0.0' },
                ],
                platform: 'Windows',
                platformVersion: '15.0.0',
                architecture: 'x86',
                model: '',
                mobile: false,
                bitness: '64',
                wow64: false,
            },
        });
        // Con límite de tiempo: si el motor no contesta este pedido, se sigue
        // igual (queda al menos el texto de identificación ya cambiado).
        await withTimeout(command, 4000, 'El ajuste de identificación del navegador');
    } catch (err) {
        log(`No se pudo ajustar la identificación completa del navegador: ${(err as Error).message}`);
    }
}

function log(text: string): void {
    console.log(`[ALYA][Spotify] ${text}`);
}

async function getWindow(): Promise<BrowserWindow> {
    if (spotifyWindow && !spotifyWindow.isDestroyed()) return spotifyWindow;

    // La identificación se fija en la sesión ANTES de crear la ventana:
    // cambiarla después no afecta a una ventana que ya existe (por eso el
    // primer intento seguía presentándose como Electron).
    session.fromPartition(PARTITION).setUserAgent(desktopChrome().userAgent);

    spotifyWindow = new BrowserWindow({
        width: 1120,
        height: 760,
        show: false,
        title: 'ALYA — Spotify',
        backgroundColor: '#121212',
        icon: getResourcePath('build', 'icon.ico'),
        webPreferences: {
            partition: PARTITION,
            contextIsolation: true,
            backgroundThrottling: false, // que la página cargue igual aunque la ventana esté oculta
        },
    });
    spotifyWindow.setMenu(null);

    // El ajuste de identificación se le pide a la página, así que primero
    // tiene que existir una: se carga una en blanco. (Pedírselo a una
    // ventana recién creada y vacía se quedaba esperando para siempre — eso
    // era lo que dejaba a ALYA en "Procesando…".)
    await withTimeout(spotifyWindow.loadURL('about:blank'), 5000, 'La ventana de Spotify').catch(() => { });
    await applyDesktopIdentity(spotifyWindow);

    // Cerrar la ventana solo la oculta: así la sesión y la página siguen listas.
    spotifyWindow.on('close', (event) => {
        event.preventDefault();
        spotifyWindow?.hide();
    });

    return spotifyWindow;
}

function searchUrl(query: string): string {
    return `https://open.spotify.com/search/${encodeURIComponent(query)}/tracks`;
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Espera una operación, pero no para siempre: si no termina en "ms",
 * falla con un error claro. Todo lo que se le pide a la ventana de
 * Spotify pasa por acá — una página que no contesta nunca debe dejar a
 * ALYA pegada en "Procesando…".
 */
function withTimeout<T>(operation: Promise<T>, ms: number, what: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`${what} no respondió a tiempo.`)), ms);
        operation.then(
            (value) => {
                clearTimeout(timer);
                resolve(value);
            },
            (err) => {
                clearTimeout(timer);
                reject(err);
            }
        );
    });
}

/** Ejecuta código dentro de la página de Spotify, con límite de tiempo. */
function runInPage<T>(win: BrowserWindow, code: string, ms = 6000): Promise<T> {
    return withTimeout(win.webContents.executeJavaScript(code, true) as Promise<T>, ms, 'La página de Spotify');
}

async function load(win: BrowserWindow, url: string): Promise<void> {
    try {
        await Promise.race([
            win.loadURL(url),
            new Promise<void>((_resolve, reject) =>
                setTimeout(() => reject(new Error('Spotify tardó demasiado en cargar.')), LOAD_TIMEOUT_MS)
            ),
        ]);
    } catch (err) {
        // ERR_ABORTED aparece cuando la página se redirige sola mientras
        // carga: no es un fallo, la página termina cargando igual.
        if (!String((err as Error).message).includes('ERR_ABORTED')) throw err;
    }
}

async function isMobilePlayer(win: BrowserWindow): Promise<boolean> {
    await sleep(1200); // la redirección a la versión móvil ocurre apenas carga
    return runInPage<boolean>(
        win,
        `/mobile web player/i.test(document.title) || /utm_medium=mobile|fallback=getapp/.test(location.href)`
    ).catch(() => false);
}

/** Espera a que aparezcan filas de resultados. Devuelve si aparecieron. */
async function waitForRows(win: BrowserWindow, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const count = await runInPage<number>(
            win,
            `document.querySelectorAll('[data-testid="tracklist-row"]').length`,
            4000
        ).catch(() => 0);
        if (count > 0) return true;
        await sleep(400);
    }
    return false;
}

// Lo que se ejecuta DENTRO de la página de resultados (ya cargada). Lee
// las primeras filas, elige la que coincide con el título y artista
// pedidos y pulsa su botón de "Añadir a Canciones que te gustan". Ese
// botón es el único de la fila con estado marcado/desmarcado
// (aria-checked), así se lo encuentra sin depender del idioma de Spotify.
function buildSaveScript(wanted: { title: string; artist: string }): string {
    return `
(async () => {
    const wanted = ${JSON.stringify(wanted)};
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const allRows = () => [...document.querySelectorAll('[data-testid="tracklist-row"]')];

    // Para comparar: minúsculas, sin acentos, sin lo que va entre paréntesis.
    const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
        .replace(/\\(.*?\\)|\\[.*?\\]/g, ' ').replace(/[^a-z0-9]+/g, ' ').trim();
    const tokens = (s) => norm(s).split(' ').filter((t) => t.length > 1);
    // Qué parte de las palabras de "a" aparece en "b" (0 a 1).
    const overlap = (a, b) => {
        const A = tokens(a); const B = new Set(tokens(b));
        return A.length ? A.filter((t) => B.has(t)).length / A.length : 0;
    };

    await sleep(900); // que la lista termine de llenarse

    const loggedOut = !!document.querySelector('[data-testid="login-button"]');
    const rows = allRows().slice(0, 10).map((row) => ({
        row,
        title: (row.querySelector('a[href*="/track/"]')?.textContent || '').trim(),
        artist: [...row.querySelectorAll('a[href*="/artist/"]')].map((a) => a.textContent.trim()).join(', '),
    }));

    const hasArtist = tokens(wanted.artist).length > 0;
    const scored = rows.map((r) => {
        const titleIn = overlap(wanted.title, r.title);
        const titleBack = overlap(r.title, wanted.title);
        const artistScore = hasArtist ? Math.max(overlap(wanted.artist, r.artist), overlap(r.artist, wanted.artist)) : 0;
        // Sin artista para contrastar, el título tiene que coincidir casi exacto.
        const titleOk = titleIn >= 0.75 && titleBack >= (hasArtist ? 0.5 : 0.75);
        const artistOk = !hasArtist || artistScore >= 0.5;
        return { ...r, ok: titleOk && artistOk, score: titleIn + titleBack + artistScore };
    });

    const candidates = scored.slice(0, 3).map((r) => ({ title: r.title, artist: r.artist }));
    const best = scored.filter((r) => r.ok).sort((a, b) => b.score - a.score)[0];
    if (!best) return { status: 'no_match', candidates };

    const found = { title: best.title, artist: best.artist };
    if (loggedOut) return { status: 'login', ...found };

    const likeButton = () => best.row.querySelector('button[aria-checked]');
    const button = likeButton();
    if (!button) return { status: 'unconfirmed', ...found, detail: 'no encontré el botón de añadir en la fila' };
    if (button.getAttribute('aria-checked') === 'true') return { status: 'already', ...found };

    button.click();

    const until = Date.now() + 6000;
    while (Date.now() < until) {
        await sleep(200);
        const current = likeButton();
        if (current && current.getAttribute('aria-checked') === 'true') return { status: 'saved', ...found };
    }
    return { status: 'unconfirmed', ...found, detail: 'pulsé el botón pero no quedó marcado' };
})()
`;
}

// Foto de lo que muestra la página cuando no aparecen resultados, para
// poder entender por qué (queda en la consola).
const DIAGNOSTIC_SCRIPT = `({
    url: location.href,
    title: document.title,
    mobile: /mobile web player/i.test(document.title) || /utm_medium=mobile|fallback=getapp/.test(location.href),
    text: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 260),
    userAgent: navigator.userAgent,
})`;

/**
 * Busca una canción en Spotify y la guarda en "Canciones que te gustan",
 * SOLO si encuentra una que coincida con el título (y el artista, si se da).
 * NUNCA rechaza: cualquier problema vuelve como status 'error'.
 */
const TOTAL_TIMEOUT_MS = 75000; // pase lo que pase, la herramienta contesta antes de esto

export async function saveToSpotifyLikedSongs(title: string, artist = ''): Promise<SpotifySaveResult> {
    const cleanTitle = title.replace(/\s+/g, ' ').trim();
    const cleanArtist = artist.replace(/\s+/g, ' ').trim();
    if (!cleanTitle) return { status: 'error', message: 'Falta el título de la canción.' };
    if (busy) return { status: 'error', message: 'Ya estoy guardando otra canción en Spotify, dame un momento.' };

    busy = true;
    log(`Pedido: guardar "${cleanTitle}"${cleanArtist ? ` de ${cleanArtist}` : ''}.`);
    try {
        return await withTimeout(searchAndSave(cleanTitle, cleanArtist), TOTAL_TIMEOUT_MS, 'Spotify');
    } catch (err) {
        // Se pasó del límite total (o falló algo inesperado): se descarta la
        // ventana para que el próximo intento arranque limpio.
        log(`Abandonado: ${(err as Error).message}`);
        if (spotifyWindow && !spotifyWindow.isDestroyed()) spotifyWindow.destroy();
        spotifyWindow = null;
        return {
            status: 'error',
            message: `No pude usar Spotify: ${(err as Error).message} Es un problema técnico con la página, no con la canción.`,
        };
    } finally {
        busy = false;
    }
}

async function searchAndSave(cleanTitle: string, cleanArtist: string): Promise<SpotifySaveResult> {
    const query = `${cleanTitle} ${cleanArtist}`.trim();
    const asked = `"${cleanTitle}"${cleanArtist ? ` de ${cleanArtist}` : ''}`;

    try {
        const win = await getWindow();
        const url = searchUrl(query);
        const wasVisible = win.isVisible();
        log(`Buscando ${asked} → ${url}`);
        await load(win, url);

        // Si aun así Spotify mandó su versión para celulares, puede ser por
        // una preferencia que dejó guardada en un intento anterior: se
        // borran los datos de Spotify de ESTA ventana y se prueba una vez más.
        let stillMobile = false;
        if (await isMobilePlayer(win)) {
            log('Spotify entregó la versión para celulares; borro sus datos guardados en esta ventana y reintento.');
            await withTimeout(win.webContents.session.clearStorageData(), 8000, 'Borrar los datos de Spotify').catch(() => { });
            await load(win, url);
            stillMobile = await isMobilePlayer(win);
        }

        // Primero con la ventana oculta; si los resultados no aparecen, se la
        // muestra (sin quitarte el foco) por si la página necesita estar a la vista.
        // (si sigue siendo la versión móvil no hay nada que esperar)
        let ready = stillMobile ? false : await waitForRows(win, WAIT_HIDDEN_MS);
        let shownToHelp = false;
        if (!ready && !stillMobile && !win.isVisible()) {
            log('Los resultados no aparecieron con la ventana oculta; la muestro y sigo esperando.');
            win.showInactive();
            shownToHelp = true;
            ready = await waitForRows(win, WAIT_VISIBLE_MS);
        }

        if (!ready) {
            const snapshot = await runInPage<{ mobile?: boolean }>(win, DIAGNOSTIC_SCRIPT).catch(() => null);
            log(`La página de Spotify no mostró resultados. Lo que se ve: ${JSON.stringify(snapshot)}`);
            win.show();
            return {
                status: 'not_loaded',
                message:
                    (snapshot?.mobile
                        ? 'Spotify entregó su versión para celulares en vez del reproductor de escritorio, y ahí no puedo buscar ni guardar. '
                        : 'La página de Spotify no llegó a mostrar resultados, así que no pude buscar la canción. ') +
                    'Esto NO significa que la canción no exista en Spotify: es un problema técnico con la página. ' +
                    'Dejé la ventana de Spotify abierta para ver qué muestra; el detalle quedó en la consola.',
            };
        }

        const found = await runInPage<{
            status: SpotifySaveStatus;
            title?: string;
            artist?: string;
            candidates?: SpotifyCandidate[];
            detail?: string;
        }>(win, buildSaveScript({ title: cleanTitle, artist: cleanArtist }), 20000);
        log(`Resultado: ${JSON.stringify(found)}`);

        const song = found.title ? `"${found.title}"${found.artist ? ` de ${found.artist}` : ''}` : asked;

        switch (found.status) {
            case 'saved':
                if (shownToHelp && !wasVisible) win.hide();
                return { ...found, message: `Guardé ${song} en Canciones que te gustan.` };

            case 'already':
                if (shownToHelp && !wasVisible) win.hide();
                return { ...found, message: `${song} ya estaba en Canciones que te gustan.` };

            case 'login':
                // Primera vez: hay que iniciar sesión. Se muestra la ventana en la
                // pantalla de inicio de sesión; al terminar, Spotify vuelve solo a
                // la búsqueda de esta canción.
                await load(win, `https://accounts.spotify.com/login?continue=${encodeURIComponent(url)}`).catch(() => { });
                win.show();
                win.focus();
                return {
                    ...found,
                    message:
                        `Encontré ${song} en Spotify, pero todavía no hay sesión de Spotify iniciada en ALYA. ` +
                        'Abrí una ventana para iniciar sesión (solo hace falta una vez). Cuando termines, ' +
                        'pídeme de nuevo que guarde la canción.',
                };

            case 'no_match': {
                if (shownToHelp && !wasVisible) win.hide();
                const similar = (found.candidates ?? [])
                    .map((c) => `"${c.title}" de ${c.artist}`)
                    .join('; ');
                return {
                    status: 'no_match',
                    candidates: found.candidates,
                    message:
                        `Busqué ${asked} en Spotify y ningún resultado coincide, así que NO guardé nada. ` +
                        (similar ? `Lo que devolvió la búsqueda: ${similar}. ` : '') +
                        'Puede que en Spotify tenga otro título o que haya que buscarla con otras palabras.',
                };
            }

            default:
                // No se pudo confirmar: se deja la búsqueda a la vista para terminar a mano.
                win.show();
                win.focus();
                return {
                    ...found,
                    status: 'unconfirmed',
                    message:
                        `Encontré ${song}, pero no pude confirmar que quedara guardada (${found.detail ?? 'sin detalle'}). ` +
                        'Te dejé abierta la búsqueda en Spotify: el botón de añadir está al lado de la canción.',
                };
        }
    } catch (err) {
        log(`Error: ${(err as Error).message}`);
        return { status: 'error', message: `No pude usar Spotify: ${(err as Error).message}` };
    }
}

interface FoundTrack {
    id: string;
    title: string;
    artist: string;
    coverage: number;
    score: number;
}

interface SearchProbe {
    url: string;
    rowCount: number;
    best: FoundTrack | null;
    candidates: Array<{ title: string; artist: string; coverage: number }>;
}

const STRONG_MATCH_COVERAGE = 0.8;
const ACCEPTABLE_MATCH_COVERAGE = 0.6;
const PARTIAL_GRACE_MS = 1000;

function buildFindTrackScript(query: string): string {
    return `
(() => {
    const query = ${JSON.stringify(query)};
    const rows = [...document.querySelectorAll('[data-testid="tracklist-row"]')].slice(0, 20);
    if (!rows.length) return { url: location.href, rowCount: 0, best: null, candidates: [] };

    // Mantiene palabras entre paréntesis/corchetes porque ahí suelen ir "Remix", "Live", etc.
    // Conserva títulos de 1 carácter (ej. "X", "U") y quita conectores solo en la búsqueda.
    const norm = (s) => (s || '').toLowerCase().normalize('NFD').replace(/[\\u0300-\\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ').trim();
    const tokens = (s) => norm(s).split(' ').filter((t) => t.length > 0);
    const CONNECTORS = new Set(['de', 'del', 'by', 'feat', 'ft']);
    const rawQTokens = [...new Set(tokens(query))];
    const filteredQ = rawQTokens.filter((t) => !CONNECTORS.has(t));
    const qTokens = filteredQ.length ? filteredQ : rawQTokens;
    const qSet = new Set(qTokens);
    const qNorm = norm(query);

    const NOISE_TAGS = ['slowed', 'sped', 'instrumental', 'karaoke', 'cover', '8d', 'reverb', 'nightcore'];

    const parsed = rows.map((row, index) => {
        const link = row.querySelector('a[href*="/track/"]');
        const href = link ? link.getAttribute('href') || '' : '';
        const match = /\\/track\\/([A-Za-z0-9]+)/.exec(href);
        if (!match) return null;
        const title = (link.textContent || '').trim();
        const artist = [...row.querySelectorAll('a[href*="/artist/"]')].map((a) => a.textContent.trim()).join(', ');
        if (!title) return null;

        const titleTokens = new Set(tokens(title));
        const allTokens = new Set([...titleTokens, ...tokens(artist)]);
        const titleMatches = qTokens.filter((t) => titleTokens.has(t)).length;
        const fullMatches = qTokens.filter((t) => allTokens.has(t)).length;
        const coverage = qTokens.length ? fullMatches / qTokens.length : 0;

        // Evita escoger "slowed/karaoke/cover" si el usuario no lo pidió.
        const noisePenalty = NOISE_TAGS.reduce((acc, tag) => {
            if (!qSet.has(tag) && titleTokens.has(tag)) return acc + 0.25;
            return acc;
        }, 0);

        const titleNorm = norm(title);
        const exactTitleBonus = qNorm && titleNorm === qNorm ? 0.5 : 0;
        const phraseBonus = !exactTitleBonus && qNorm && titleNorm.includes(qNorm) ? 0.25 : 0;
        const orderPenalty = index * 0.01;
        const valid = qTokens.length === 0 ? true : titleMatches >= 1 && coverage >= ${ACCEPTABLE_MATCH_COVERAGE};
        const score = coverage + exactTitleBonus + phraseBonus - noisePenalty - orderPenalty;

        return {
            id: match[1],
            title,
            artist,
            coverage,
            score,
            valid,
        };
    }).filter(Boolean);

    const candidates = parsed
        .slice(0, 3)
        .map((r) => ({ title: r.title, artist: r.artist, coverage: Number(r.coverage.toFixed(2)) }));

    const valid = parsed.filter((r) => r.valid).sort((a, b) => b.score - a.score);
    const best = valid.length
        ? { id: valid[0].id, title: valid[0].title, artist: valid[0].artist, coverage: valid[0].coverage, score: valid[0].score }
        : null;

    return { url: location.href, rowCount: rows.length, best, candidates };
})()
`;
}

async function waitForBestTrack(win: BrowserWindow, query: string, timeoutMs: number): Promise<FoundTrack | null> {
    const deadline = Date.now() + timeoutMs;
    const normCheck = (s: string): string =>
        s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
    const expectedToken = normCheck(query).split(' ').find((t) => t.length > 0 && !['de', 'del', 'by', 'feat', 'ft'].includes(t)) ?? '';
    const script = buildFindTrackScript(query);
    let bestSeen: FoundTrack | null = null;
    let firstPartialAt: number | null = null;
    let lastProbe: SearchProbe | null = null;

    while (Date.now() < deadline) {
        const probe = await runInPage<SearchProbe | null>(win, script, 3500).catch(() => null);
        if (probe) {
            lastProbe = probe;
            let decodedUrl = probe.url;
            try { decodedUrl = decodeURIComponent(probe.url); } catch { /* mantener URL original */ }
            const lowerUrl = decodedUrl.toLowerCase();
            const searchPathTokens = normCheck((lowerUrl.split('/search/')[1] ?? '').split('/')[0] ?? '').split(' ');
            const onExpectedPage = lowerUrl.includes('/search/')
                && (!expectedToken || searchPathTokens.includes(expectedToken));

            if (onExpectedPage && probe.best && /^[A-Za-z0-9]+$/.test(probe.best.id)) {
                if (probe.best.coverage >= STRONG_MATCH_COVERAGE) {
                    return probe.best;
                }
                if (!bestSeen || probe.best.score > bestSeen.score) {
                    bestSeen = probe.best;
                }
                if (firstPartialAt === null) firstPartialAt = Date.now();
                if (Date.now() - firstPartialAt >= PARTIAL_GRACE_MS) {
                    return bestSeen;
                }
            }
        }
        await sleep(200);
    }

    if (bestSeen) return bestSeen;
    if (lastProbe) {
        log(`Sin coincidencia clara para "${query}" (filas=${lastProbe.rowCount}, top=${JSON.stringify(lastProbe.candidates)}).`);
    }
    return null;
}

async function openSearchFallback(query: string, desktop: boolean): Promise<SpotifyPlayResult> {
    const target = desktop
        ? `spotify:search:${encodeURIComponent(query)}`
        : searchUrl(query);
    await shell.openExternal(target);
    return {
        status: 'opened_search',
        message: desktop
            ? `Te abrí la búsqueda de "${query}" en Spotify para que la reproduzcas al instante.`
            : `Te abrí la búsqueda de "${query}" en Spotify Web.`,
    };
}

/**
 * Busca y abre/reproduce una canción en Spotify SIN Client ID ni API oficial.
 * Si Spotify Desktop está instalado usa `spotify:track:<id>:play`; si no, abre
 * la canción exacta en el navegador real. Si la búsqueda web tarda o pide login,
 * cae en `spotify:search:<query>` para no dejar al usuario esperando.
 */
export async function playSpotifyWithoutApi(query: string): Promise<SpotifyPlayResult> {
    const cleanQuery = query.replace(/\s+/g, ' ').trim();
    if (!cleanQuery) return { status: 'error', message: 'Falta el nombre de la canción.' };

    const desktop = await hasSpotifyDesktop();

    if (busy) {
        return openSearchFallback(cleanQuery, desktop).catch((err) => ({
            status: 'error',
            message: `No pude abrir Spotify: ${(err as Error).message}`,
        }));
    }

    busy = true;
    log(`Reproducción rápida sin API: "${cleanQuery}" (desktop=${desktop}).`);
    try {
        const win = await getWindow();
        await load(win, searchUrl(cleanQuery));
        const track = await waitForBestTrack(win, cleanQuery, PLAY_WAIT_MS);

        if (!track) {
            log(`No aparecieron resultados rápidos para "${cleanQuery}"; abro búsqueda directa.`);
            return await openSearchFallback(cleanQuery, desktop);
        }

        const label = track.artist ? `"${track.title}" de ${track.artist}` : `"${track.title}"`;
        if (desktop) {
            await shell.openExternal(`spotify:track:${track.id}:play`);
            log(`Abriendo en Spotify Desktop: spotify:track:${track.id}:play (${label})`);
            return {
                status: 'playing_desktop',
                title: track.title,
                artist: track.artist,
                message: `Listo, puse ${label} en Spotify.`,
            };
        }

        await shell.openExternal(`https://open.spotify.com/track/${track.id}`);
        log(`Abriendo en navegador: open.spotify.com/track/${track.id} (${label})`);
        return {
            status: 'opened_web',
            title: track.title,
            artist: track.artist,
            message: `Te abrí ${label} en Spotify Web.`,
        };
    } catch (err) {
        log(`Error en reproducción rápida (${(err as Error).message}); probando búsqueda directa.`);
        return openSearchFallback(cleanQuery, desktop).catch(() => ({
            status: 'error',
            message: `No pude reproducir "${cleanQuery}" en Spotify: ${(err as Error).message}`,
        }));
    } finally {
        busy = false;
    }
}