import { exec, spawn } from 'child_process';
import * as fs from 'fs';
import { shell } from 'electron';

export interface InstalledProgram {
    name: string;
    appId: string; // ruta de acceso directo, o AppID de una app de la Store
    isStoreApp: boolean;
}

function normalize(text: string): string {
    return text
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .replace(/[^a-z0-9]+/g, ' ')
        .trim();
}

function distance(a: string, b: string): number {
    let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const current = [i];
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            current[j] = Math.min(current[j - 1] + 1, previous[j] + 1, previous[j - 1] + cost);
        }
        previous = current;
    }
    return previous[b.length];
}

// Menor puntaje es mejor; null significa que no coincide.
function matchScore(name: string, query: string): number | null {
    const full = normalize(name);
    const target = normalize(query);
    if (!target) return null;
    const joined = full.replace(/ /g, '');
    const wanted = target.replace(/ /g, '');

    let score: number | null = null;
    if (joined === wanted) score = 0;
    else if (full.startsWith(target) || joined.startsWith(wanted)) score = 1;
    else if (full.includes(target) || joined.includes(wanted)) score = 2;
    else if (wanted.length >= 4) {
        // Tolera errores del reconocimiento de voz, como "fortnait" por "Fortnite".
        const allowed = Math.min(2, Math.floor(wanted.length / 4));
        const best = Math.min(...[joined, ...full.split(' ')].map((part) => distance(part, wanted)));
        if (best <= allowed) score = 3 + best;
    }
    if (score === null) return null;
    const isUninstaller = /uninstall|desinstalar/.test(full) && !/uninstall|desinstalar/.test(target);
    return isUninstaller ? score + 10 : score;
}

/**
 * Busca un programa/juego/app instalado por nombre (coincidencia
 * parcial o aproximada), usando Get-StartApps de PowerShell — lista TODO lo que
 * aparece en tu Menú Inicio en un solo lugar: apps normales, juegos
 * (la mayoría de los de Steam/Epic que crean acceso directo), Y apps
 * de la Microsoft Store (que NO usan accesos directos normales, así
 * que un escaneo de archivos por su cuenta nunca las encontraría).
 */
export function findInstalledProgram(query: string): Promise<InstalledProgram[]> {
    return new Promise((resolve, reject) => {
        const script = 'Get-StartApps | ConvertTo-Json -Compress';

        exec(`powershell -NoProfile -Command "${script}"`, { timeout: 15000, maxBuffer: 10 * 1024 * 1024 }, (error, stdout) => {
            if (error) {
                return reject(new Error(`No pude consultar el Menú Inicio: ${error.message}`));
            }

            let apps: Array<{ Name: string; AppID: string }>;
            try {
                const parsed = JSON.parse(stdout);
                apps = Array.isArray(parsed) ? parsed : [parsed];
            } catch {
                return reject(new Error('No pude leer la lista de apps instaladas.'));
            }

            const matches = apps
                .flatMap((a) => {
                    const score = a.Name ? matchScore(a.Name, query) : null;
                    return score === null ? [] : [{ ...a, score }];
                })
                .sort((x, y) => x.score - y.score || x.Name.length - y.Name.length)
                .slice(0, 10)
                .map((a) => ({
                    name: a.Name,
                    appId: a.AppID,
                    // Las apps de la Store tienen un AppID con "!" (PackageFamilyName!AppId).
                    // Las normales tienen la ruta completa a su acceso directo (.lnk).
                    isStoreApp: a.AppID.includes('!'),
                }));

            resolve(matches);
        });
    });
}

/**
 * Abre un programa/app encontrado con findInstalledProgram, sin pasar por
 * la consola. Un acceso directo o ejecutable que existe se abre con
 * Windows; el resto (apps de la Store y IDs de apps registradas) por
 * shell:appsFolder.
 */
export async function launchProgram(program: InstalledProgram): Promise<void> {
    if (!program.isStoreApp && fs.existsSync(program.appId)) {
        const error = await shell.openPath(program.appId);
        if (error) throw new Error(`No pude abrir "${program.name}": ${error}`);
        return;
    }

    await new Promise<void>((resolve, reject) => {
        const child = spawn('explorer.exe', [`shell:appsFolder\\${program.appId}`], {
            detached: true,
            stdio: 'ignore',
            windowsHide: true,
        });
        child.once('error', (error) => reject(new Error(`No pude abrir "${program.name}": ${error.message}`)));
        child.once('spawn', () => {
            child.unref();
            resolve();
        });
    });
}