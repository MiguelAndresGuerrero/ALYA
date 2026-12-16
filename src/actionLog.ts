import { app } from 'electron';
import * as fs from 'fs';
import * as path from 'path';
import { redactSecrets } from './secrets';

export type ActionStatus = 'hecha' | 'falló' | 'esperando confirmación' | 'confirmada' | 'cancelada' | 'bloqueada';

export interface ActionEntry {
    at: number;
    tool: string;
    detail: string;
    status: ActionStatus;
    reason?: string;
}

const LOG_FILE = () => path.join(app.getPath('userData'), 'registro-acciones.json');
const MAX_ENTRIES = 300;
const MAX_ACTIONS_PER_MINUTE = 8;
const PAUSE_MS = 2 * 60 * 1000;

let entries: ActionEntry[] | null = null;
let saveTimer: NodeJS.Timeout | null = null;
const recent: number[] = [];
let pausedUntil = 0;

function load(): ActionEntry[] {
    if (entries) return entries;
    try {
        const parsed = JSON.parse(fs.readFileSync(LOG_FILE(), 'utf8'));
        entries = Array.isArray(parsed) ? (parsed as ActionEntry[]).slice(-MAX_ENTRIES) : [];
    } catch {
        entries = [];
    }
    return entries;
}

function scheduleSave(): void {
    if (saveTimer) return;
    saveTimer = setTimeout(() => {
        saveTimer = null;
        try {
            fs.mkdirSync(path.dirname(LOG_FILE()), { recursive: true });
            fs.writeFileSync(LOG_FILE(), JSON.stringify(load()), 'utf8');
        } catch (err) {
            console.warn('[ALYA] No se pudo guardar el registro de acciones:', (err as Error).message);
        }
    }, 500);
}

export function recordAction(tool: string, detail: string, status: ActionStatus, reason?: string): void {
    const list = load();
    list.push({ at: Date.now(), tool, detail: redactSecrets(detail).slice(0, 200), status, ...(reason ? { reason } : {}) });
    if (list.length > MAX_ENTRIES) list.splice(0, list.length - MAX_ENTRIES);
    scheduleSave();
}

export function recentActions(limit = 20): ActionEntry[] {
    return load().slice(-limit).reverse();
}

export function actionsPausedFor(): number {
    return Math.max(0, pausedUntil - Date.now());
}

export function allowSensitiveAction(): boolean {
    const now = Date.now();
    if (now < pausedUntil) return false;
    while (recent.length > 0 && now - recent[0] > 60000) recent.shift();
    if (recent.length >= MAX_ACTIONS_PER_MINUTE) {
        pausedUntil = now + PAUSE_MS;
        recent.length = 0;
        console.warn('[ALYA] Demasiadas acciones delicadas seguidas: se frenan 2 minutos.');
        return false;
    }
    recent.push(now);
    return true;
}