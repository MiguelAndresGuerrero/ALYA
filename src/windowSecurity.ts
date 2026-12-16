import { app, session, shell, type BrowserWindow, type Session, type WebContents } from 'electron';
import * as path from 'path';
import { pathToFileURL } from 'url';

const APP_PAGES = pathToFileURL(__dirname + path.sep).href.toLowerCase();

const APP_PAGE_PERMISSIONS = new Set(['media', 'display-capture', 'fullscreen', 'clipboard-sanitized-write']);
const WEB_PAGE_PERMISSIONS = new Set(['fullscreen', 'clipboard-sanitized-write', 'mediaKeySystem']);

export function isAppPage(url: string): boolean {
    return url.toLowerCase().startsWith(APP_PAGES);
}

function pageOf(contents: WebContents | null, fallback: string): string {
    try {
        return contents?.getURL() || fallback;
    } catch {
        return fallback;
    }
}

export function lockAppWindow(win: BrowserWindow): void {
    const contents = win.webContents;
    const block = (event: Electron.Event, url: string) => {
        if (isAppPage(url)) return;
        event.preventDefault();
        console.warn(`[ALYA] Se bloqueó un intento de llevar una ventana de ALYA a ${url.slice(0, 120)}`);
    };
    contents.on('will-navigate', block);
    contents.on('will-redirect', block);
    contents.setWindowOpenHandler(({ url }) => {
        if (/^https:\/\//i.test(url)) shell.openExternal(url).catch(() => { });
        return { action: 'deny' };
    });
}

function guardSession(target: Session, allowed: (pageUrl: string, permission: string) => boolean): void {
    target.setPermissionRequestHandler((contents, permission, callback, details) => {
        const pageUrl = pageOf(contents, details.requestingUrl ?? '');
        const ok = allowed(pageUrl, permission);
        if (!ok) console.warn(`[ALYA] Permiso "${permission}" negado a ${pageUrl.slice(0, 120)}`);
        callback(ok);
    });
    target.setPermissionCheckHandler((contents, permission, _origin, details) =>
        allowed(pageOf(contents, details.requestingUrl ?? ''), permission)
    );
}

export function guardSessions(webPartitions: string[]): void {
    guardSession(session.defaultSession, (pageUrl, permission) => isAppPage(pageUrl) && APP_PAGE_PERMISSIONS.has(permission));
    for (const partition of webPartitions) {
        guardSession(session.fromPartition(partition), (_pageUrl, permission) => WEB_PAGE_PERMISSIONS.has(permission));
    }

    app.on('web-contents-created', (_event, contents) => {
        contents.on('will-attach-webview', (event) => event.preventDefault());
        contents.setWindowOpenHandler(() => ({ action: 'deny' }));
        contents.on('will-navigate', (event, url) => {
            if (!/^(https?:|about:blank)/i.test(url) && !isAppPage(url)) event.preventDefault();
        });
    });
}