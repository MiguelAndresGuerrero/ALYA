import { app, safeStorage } from 'electron';
import * as fs from 'fs';
import * as path from 'path';

export const SECRET_KEYS = ['GEMINI_API_KEY', 'AUDD_API_TOKEN', 'SPOTIFY_CLIENT_ID', 'SPOTIFY_CLIENT_SECRET', 'YOUTUBE_API_KEY'];

const STORE_FILE = () => path.join(app.getPath('userData'), 'claves.dat');

export function canEncrypt(): boolean {
    try {
        return safeStorage.isEncryptionAvailable();
    } catch {
        return false;
    }
}

function writeAtomic(file: string, data: Buffer | string): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, data);
    fs.renameSync(temp, file);
}

function readStore(): Record<string, string> {
    try {
        const parsed = JSON.parse(safeStorage.decryptString(fs.readFileSync(STORE_FILE())));
        return parsed && typeof parsed === 'object' ? (parsed as Record<string, string>) : {};
    } catch {
        return {};
    }
}

function writeStore(values: Record<string, string>): void {
    writeAtomic(STORE_FILE(), safeStorage.encryptString(JSON.stringify(values)));
}

function parseEnv(text: string): Array<{ line: string; key: string | null; value: string }> {
    return text.split(/\r?\n/).map((line) => {
        const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
        return match ? { line, key: match[1], value: match[2].replace(/^["']|["']$/g, '') } : { line, key: null, value: '' };
    });
}

export function loadSecrets(migrateFrom: string | null): void {
    if (!canEncrypt()) {
        console.warn('[ALYA] Windows no permite cifrar en este momento: las claves siguen en el .env.');
        return;
    }
    const store = readStore();

    if (migrateFrom && fs.existsSync(migrateFrom)) {
        const entries = parseEnv(fs.readFileSync(migrateFrom, 'utf8'));
        const found = entries.filter((entry) => entry.key && SECRET_KEYS.includes(entry.key) && entry.value);
        if (found.length > 0) {
            for (const entry of found) store[entry.key as string] = entry.value;
            writeStore(store);
            const kept = entries.filter((entry) => !(entry.key && SECRET_KEYS.includes(entry.key))).map((entry) => entry.line);
            writeAtomic(migrateFrom, kept.join('\n').trim() + '\n');
            console.log(`[ALYA] ${found.length} clave(s) pasaron del .env al almacén cifrado.`);
        }
    }

    for (const [key, value] of Object.entries(store)) {
        if (SECRET_KEYS.includes(key) && !process.env[key]) process.env[key] = value;
    }
}

export function saveSecrets(updates: Record<string, string>): boolean {
    if (!canEncrypt()) return false;
    const store = readStore();
    for (const [key, value] of Object.entries(updates)) {
        if (!SECRET_KEYS.includes(key)) continue;
        store[key] = value;
        process.env[key] = value;
    }
    writeStore(store);
    return true;
}

export function saveProtectedJson(file: string, value: unknown): void {
    const json = JSON.stringify(value);
    writeAtomic(file, canEncrypt() ? safeStorage.encryptString(json) : json);
}

export function loadProtectedJson<T>(file: string): T | null {
    let raw: Buffer;
    try {
        raw = fs.readFileSync(file);
    } catch {
        return null;
    }
    if (canEncrypt()) {
        try {
            return JSON.parse(safeStorage.decryptString(raw)) as T;
        } catch {
        }
    }
    try {
        const value = JSON.parse(raw.toString('utf8')) as T;
        if (canEncrypt()) saveProtectedJson(file, value);
        return value;
    } catch {
        return null;
    }
}