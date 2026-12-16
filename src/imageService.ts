import { app, utilityProcess, type UtilityProcess } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isSensitivePath } from './secrets';
import type { EditResult, EditStep, NormalizedBox } from './imageTools';

// Lado del proceso principal: elige de dónde sale la imagen, manda el
// trabajo a imageWorker.js y responde cuando el proceso pide ubicar una zona.

const MAX_SOURCE_BYTES = 50 * 1024 * 1024;
const EDIT_TIMEOUT_MS = 90000;
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.avif', '.heic', '.heif']);

export type ZoneFinder = (jpegBase64: string, description: string) => Promise<NormalizedBox[]>;

let worker: UtilityProcess | null = null;
let nextJob = 1;
const jobs = new Map<number, { resolve: (result: EditResult) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }>();
let finder: ZoneFinder | null = null;

export function outputFolder(): string {
    return path.join(app.getPath('pictures'), 'ALYA');
}

/** Lee una imagen del disco con los mismos cuidados que leer_archivo. */
export function readImageFile(input: string): Buffer {
    const filePath = path.isAbsolute(input) ? input : path.join(os.homedir(), input);
    if (!fs.existsSync(filePath)) throw new Error(`No encontré la imagen: ${filePath}`);
    const realPath = fs.realpathSync.native(filePath);
    if (isSensitivePath(filePath) || isSensitivePath(realPath)) {
        throw new Error('Ese archivo está protegido y ALYA no lo abre.');
    }
    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw new Error(`Eso no es un archivo: ${filePath}`);
    if (!IMAGE_EXTENSIONS.has(path.extname(realPath).toLowerCase())) {
        throw new Error(`Eso no parece una imagen: ${filePath}`);
    }
    if (stat.size > MAX_SOURCE_BYTES) throw new Error('La imagen pesa más de 50 MB, que es el máximo.');
    return fs.readFileSync(realPath);
}

function failAll(message: string): void {
    for (const [id, job] of jobs) {
        clearTimeout(job.timer);
        job.reject(new Error(message));
        jobs.delete(id);
    }
}

function getWorker(): UtilityProcess {
    if (worker) return worker;
    const child = utilityProcess.fork(path.join(__dirname, 'imageWorker.js'), [], { serviceName: 'ALYA imágenes' });

    child.on('message', async (message: { type: string; id?: number; requestId?: number; result?: EditResult; message?: string; image?: string; description?: string }) => {
        if (message.type === 'locate' && message.requestId !== undefined) {
            try {
                if (!finder) throw new Error('No hay cómo ubicar zonas en este momento.');
                const boxes = await finder(String(message.image ?? ''), String(message.description ?? ''));
                child.postMessage({ type: 'located', requestId: message.requestId, boxes });
            } catch (err) {
                child.postMessage({ type: 'located', requestId: message.requestId, error: (err as Error).message });
            }
            return;
        }
        const job = message.id !== undefined ? jobs.get(message.id) : undefined;
        if (!job || message.id === undefined) return;
        clearTimeout(job.timer);
        jobs.delete(message.id);
        if (message.type === 'done' && message.result) job.resolve(message.result);
        else job.reject(new Error(message.message ?? 'No se pudo editar la imagen.'));
    });

    child.on('exit', () => {
        if (worker === child) worker = null;
        failAll('El editor de imágenes se cerró de golpe con esta imagen. ALYA sigue bien; prueba con otra imagen o con menos pasos.');
    });

    worker = child;
    return child;
}

/** Edita en el proceso aparte. Si ese proceso falla o se cuelga, se descarta y el próximo pedido arranca uno nuevo. */
export function editImageSafely(source: Buffer, steps: EditStep[], findZone: ZoneFinder, name: string): Promise<EditResult> {
    finder = findZone;
    const child = getWorker();
    const id = nextJob++;
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
            jobs.delete(id);
            reject(new Error('La edición tardó demasiado y se canceló.'));
            child.kill();
        }, EDIT_TIMEOUT_MS);
        jobs.set(id, { resolve, reject, timer });
        child.postMessage({ type: 'edit', id, source: new Uint8Array(source), steps, folder: outputFolder(), name });
    });
}