import * as fs from 'fs';
import * as path from 'path';
import sharp from 'sharp';

// Edición de imágenes con sharp. Corre en un proceso aparte (imageWorker.ts):
// si una imagen rara hace fallar la librería, ALYA sigue funcionando.
// La imagen original nunca se toca: el resultado se guarda como archivo nuevo.

const MAX_PIXELS = 100_000_000;
const MAX_STEPS = 12;
const MAX_ERASE_PIXELS = 400_000;
const MAX_PIECES = 40;

export type OutputFormat = 'png' | 'jpg' | 'webp' | 'avif' | 'gif' | 'tiff' | 'ico';

export interface Box {
    left: number;
    top: number;
    width: number;
    height: number;
}

/** Cajas [ymin, xmin, ymax, xmax] de 0 a 1000, como las devuelve Gemini. */
export type NormalizedBox = [number, number, number, number];

/** Busca dónde está algo en la imagen (lo hace Gemini desde el proceso principal). */
export type Locator = (jpegBase64: string, description: string) => Promise<NormalizedBox[]>;

export interface EditStep {
    accion?: unknown;
    [key: string]: unknown;
}

export interface SavedImage {
    ruta: string;
    nombre: string;
    ancho: number;
    alto: number;
    peso: string;
}

export interface EditResult extends SavedImage {
    formato: OutputFormat;
    pasos: string[];
    archivos: SavedImage[];
}

export function formatSize(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function num(value: unknown, fallback: number, min: number, max: number): number {
    const n = typeof value === 'number' ? value : parseFloat(String(value ?? ''));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function text(value: unknown): string {
    return typeof value === 'string' ? value.trim() : '';
}

function parseColor(value: unknown, fallback: string): { r: number; g: number; b: number } {
    const named: Record<string, string> = {
        blanco: '#ffffff', negro: '#000000', rojo: '#e53935', verde: '#43a047', azul: '#1e88e5',
        amarillo: '#fdd835', naranja: '#fb8c00', morado: '#8e24aa', rosado: '#ec407a', gris: '#9e9e9e',
    };
    const raw = text(value).toLowerCase();
    let hex = named[raw] ?? (raw || fallback);
    if (!/^#?[0-9a-f]{6}$/i.test(hex)) hex = fallback;
    const clean = hex.replace('#', '');
    return {
        r: parseInt(clean.slice(0, 2), 16),
        g: parseInt(clean.slice(2, 4), 16),
        b: parseInt(clean.slice(4, 6), 16),
    };
}

function escapeXml(value: string): string {
    return value.replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' })[c] as string);
}

async function decode(buffer: Buffer) {
    const image = sharp(buffer, { limitInputPixels: MAX_PIXELS }).rotate();
    const { data, info } = await image.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    return { data, width: info.width, height: info.height };
}

function encodeRaw(data: Buffer, width: number, height: number): Promise<Buffer> {
    return sharp(data, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

async function sizeOf(buffer: Buffer): Promise<{ width: number; height: number }> {
    const meta = await sharp(buffer).metadata();
    return { width: meta.width ?? 0, height: meta.height ?? 0 };
}

function clampBox(box: Box, width: number, height: number): Box | null {
    const left = Math.max(0, Math.floor(box.left));
    const top = Math.max(0, Math.floor(box.top));
    const right = Math.min(width, Math.ceil(box.left + box.width));
    const bottom = Math.min(height, Math.ceil(box.top + box.height));
    if (right - left < 1 || bottom - top < 1) return null;
    return { left, top, width: right - left, height: bottom - top };
}

/** Zona pedida en porcentajes (x, y, ancho, alto) o descrita con palabras ("la cara", "el texto de abajo"). */
async function resolveZones(step: EditStep, buffer: Buffer, locate: Locator, padding = 0): Promise<Box[]> {
    const { width, height } = await sizeOf(buffer);
    let boxes: Box[];
    const description = text(step.zona);
    if (description) {
        const small = await sharp(buffer).resize(1536, 1536, { fit: 'inside', withoutEnlargement: true }).jpeg({ quality: 85 }).toBuffer();
        const found = await locate(small.toString('base64'), description);
        boxes = found.slice(0, 10).map(([ymin, xmin, ymax, xmax]) => ({
            left: (Math.min(xmin, xmax) / 1000) * width,
            top: (Math.min(ymin, ymax) / 1000) * height,
            width: (Math.abs(xmax - xmin) / 1000) * width,
            height: (Math.abs(ymax - ymin) / 1000) * height,
        }));
        if (boxes.length === 0) throw new Error(`No encontré "${description}" en la imagen.`);
    } else if (step.x !== undefined || step.y !== undefined || step.ancho !== undefined || step.alto !== undefined) {
        boxes = [{
            left: (num(step.x, 0, 0, 100) / 100) * width,
            top: (num(step.y, 0, 0, 100) / 100) * height,
            width: (num(step.ancho, 100, 0, 100) / 100) * width,
            height: (num(step.alto, 100, 0, 100) / 100) * height,
        }];
    } else {
        throw new Error('Falta decir qué zona: con "zona" (en palabras) o con x, y, ancho y alto en porcentaje.');
    }
    return boxes
        .map((box) => {
            const padX = box.width * padding;
            const padY = box.height * padding;
            return clampBox({ left: box.left - padX, top: box.top - padY, width: box.width + padX * 2, height: box.height + padY * 2 }, width, height);
        })
        .filter((box): box is Box => box !== null);
}

/** Rellena una zona con lo que la rodea, de afuera hacia adentro (sirve para textos, marcas de agua y objetos sobre fondos simples). */
function fillFromSurroundings(data: Buffer, width: number, height: number, box: Box): void {
    const known = new Uint8Array(width * height).fill(1);
    for (let y = box.top; y < box.top + box.height; y++) {
        for (let x = box.left; x < box.left + box.width; x++) known[y * width + x] = 0;
    }

    let pending: number[] = [];
    for (let y = box.top; y < box.top + box.height; y++) {
        for (let x = box.left; x < box.left + box.width; x++) pending.push(y * width + x);
    }

    const offsets = [-1, 1, -width, width, -width - 1, -width + 1, width - 1, width + 1];
    while (pending.length > 0) {
        const filledNow: number[] = [];
        const still: number[] = [];
        for (const index of pending) {
            const x = index % width;
            let r = 0, g = 0, b = 0, a = 0, count = 0;
            for (const offset of offsets) {
                const n = index + offset;
                if (n < 0 || n >= known.length) continue;
                const nx = n % width;
                if (Math.abs(nx - x) > 1 || !known[n]) continue;
                const p = n * 4;
                r += data[p]; g += data[p + 1]; b += data[p + 2]; a += data[p + 3];
                count++;
            }
            if (count === 0) {
                still.push(index);
                continue;
            }
            const p = index * 4;
            data[p] = r / count; data[p + 1] = g / count; data[p + 2] = b / count; data[p + 3] = a / count;
            filledNow.push(index);
        }
        if (filledNow.length === 0) break;
        for (const index of filledNow) known[index] = 1;
        pending = still;
    }
}

function borderIndexes(width: number, height: number): number[] {
    const border: number[] = [];
    for (let x = 0; x < width; x++) border.push(x, (height - 1) * width + x);
    for (let y = 0; y < height; y++) border.push(y * width, y * width + width - 1);
    return border;
}

/** El color de fondo: el que más se repite en el borde (y si el borde es transparente, lo dice). */
function backgroundOf(data: Buffer, width: number, height: number): { rgb: number[]; transparent: boolean } {
    const border = borderIndexes(width, height);
    const clear = border.filter((index) => data[index * 4 + 3] < 16).length;
    if (clear > border.length * 0.6) return { rgb: [0, 0, 0], transparent: true };
    const buckets = new Map<number, number>();
    for (const index of border) {
        const p = index * 4;
        const key = ((data[p] >> 4) << 8) | ((data[p + 1] >> 4) << 4) | (data[p + 2] >> 4);
        buckets.set(key, (buckets.get(key) ?? 0) + 1);
    }
    const [topKey] = [...buckets.entries()].sort((a, b) => b[1] - a[1])[0];
    const samples = border.filter((index) => {
        const p = index * 4;
        return (((data[p] >> 4) << 8) | ((data[p + 1] >> 4) << 4) | (data[p + 2] >> 4)) === topKey;
    });
    return { rgb: [0, 1, 2].map((c) => samples.reduce((sum, index) => sum + data[index * 4 + c], 0) / samples.length), transparent: false };
}

/**
 * Encuentra las figuras separadas por el fondo (emotes, stickers, iconos en
 * una hoja) y devuelve una caja por cada una, de arriba a abajo y de
 * izquierda a derecha.
 */
async function findSeparateObjects(buffer: Buffer): Promise<Box[]> {
    const { width, height } = await sizeOf(buffer);
    const scale = Math.min(1, 500 / Math.max(width, height));
    const w = Math.max(1, Math.round(width * scale));
    const h = Math.max(1, Math.round(height * scale));
    const { data } = await sharp(buffer).resize(w, h, { fit: 'fill' }).ensureAlpha().raw().toBuffer({ resolveWithObject: true });

    const background = backgroundOf(data, w, h);
    const content = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
        const p = i * 4;
        if (data[p + 3] < 24) continue;
        if (background.transparent) {
            content[i] = 1;
            continue;
        }
        const d = Math.hypot(data[p] - background.rgb[0], data[p + 1] - background.rgb[1], data[p + 2] - background.rgb[2]);
        if (d > 40) content[i] = 1;
    }

    // Se juntan las partes muy cercanas (un texto debajo de su emote, un ojo suelto).
    const reach = Math.max(2, Math.round(Math.min(w, h) * 0.012));
    const grown = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            if (!content[y * w + x]) continue;
            for (let dy = -reach; dy <= reach; dy++) {
                const yy = y + dy;
                if (yy < 0 || yy >= h) continue;
                for (let dx = -reach; dx <= reach; dx++) {
                    const xx = x + dx;
                    if (xx >= 0 && xx < w) grown[yy * w + xx] = 1;
                }
            }
        }
    }

    const seen = new Uint8Array(w * h);
    const boxes: Array<Box & { area: number }> = [];
    for (let start = 0; start < w * h; start++) {
        if (!grown[start] || seen[start]) continue;
        let minX = w, minY = h, maxX = 0, maxY = 0, area = 0;
        const queue = [start];
        seen[start] = 1;
        for (let i = 0; i < queue.length; i++) {
            const index = queue[i];
            const x = index % w;
            const y = (index - x) / w;
            if (content[index]) {
                area++;
                if (x < minX) minX = x;
                if (y < minY) minY = y;
                if (x > maxX) maxX = x;
                if (y > maxY) maxY = y;
            }
            const neighbors = [x > 0 ? index - 1 : -1, x < w - 1 ? index + 1 : -1, y > 0 ? index - w : -1, y < h - 1 ? index + w : -1];
            for (const n of neighbors) {
                if (n >= 0 && grown[n] && !seen[n]) {
                    seen[n] = 1;
                    queue.push(n);
                }
            }
        }
        if (area > 0) boxes.push({ left: minX, top: minY, width: maxX - minX + 1, height: maxY - minY + 1, area });
    }

    const biggest = Math.max(0, ...boxes.map((box) => box.area));
    const kept = boxes.filter((box) => box.area >= biggest * 0.04);
    const rowTolerance = h * 0.05;
    kept.sort((a, b) => (Math.abs(a.top - b.top) < rowTolerance ? a.left - b.left : a.top - b.top));
    return kept.map((box) => ({
        left: box.left / scale,
        top: box.top / scale,
        width: box.width / scale,
        height: box.height / scale,
    }));
}

/** Quita un fondo liso: el color que más se repite en el borde, y todo lo parecido que esté conectado a él. */
function removePlainBackground(data: Buffer, width: number, height: number, tolerance: number): number {
    const border = borderIndexes(width, height);
    const background = backgroundOf(data, width, height);
    if (background.transparent) return 0;
    const bg = background.rgb;

    const limit = tolerance * 4.4;
    const distance = (index: number): number => {
        const p = index * 4;
        return Math.hypot(data[p] - bg[0], data[p + 1] - bg[1], data[p + 2] - bg[2]);
    };

    const visited = new Uint8Array(width * height);
    const queue: number[] = [];
    for (const index of border) {
        if (!visited[index] && distance(index) <= limit) {
            visited[index] = 1;
            queue.push(index);
        }
    }
    let removed = 0;
    for (let i = 0; i < queue.length; i++) {
        const index = queue[i];
        const d = distance(index);
        const alpha = d <= limit * 0.6 ? 0 : Math.round(((d - limit * 0.6) / (limit * 0.4)) * 255);
        data[index * 4 + 3] = Math.min(data[index * 4 + 3], alpha);
        removed++;
        const x = index % width;
        const neighbors = [x > 0 ? index - 1 : -1, x < width - 1 ? index + 1 : -1, index - width, index + width];
        for (const n of neighbors) {
            if (n < 0 || n >= visited.length || visited[n]) continue;
            visited[n] = 1;
            if (distance(n) <= limit) queue.push(n);
        }
    }
    return Math.round((removed / (width * height)) * 100);
}

function textPosition(position: string, width: number, height: number, margin: number) {
    const vertical = position.includes('arriba') ? 'top' : position.includes('abajo') ? 'bottom' : 'middle';
    const horizontal = position.includes('izquierda') ? 'left' : position.includes('derecha') ? 'right' : 'center';
    return {
        x: horizontal === 'left' ? margin : horizontal === 'right' ? width - margin : width / 2,
        y: vertical === 'top' ? margin : vertical === 'bottom' ? height - margin : height / 2,
        anchor: horizontal === 'left' ? 'start' : horizontal === 'right' ? 'end' : 'middle',
        baseline: vertical === 'top' ? 'hanging' : vertical === 'bottom' ? 'text-after-edge' : 'middle',
    };
}

/** Archivo .ico para Windows: 256 px en PNG y el resto como mapa de bits, el formato que lee cualquier programa. */
async function buildIco(buffer: Buffer): Promise<Buffer> {
    const sizes = [256, 128, 64, 48, 32, 24, 16];
    const square = await sharp(buffer)
        .resize(512, 512, { fit: 'contain', background: { r: 0, g: 0, b: 0, alpha: 0 } })
        .png()
        .toBuffer();
    const frames: Buffer[] = [];
    for (const size of sizes) {
        const resized = sharp(square).resize(size, size);
        if (size === 256) {
            frames.push(await resized.png().toBuffer());
            continue;
        }
        const { data } = await resized.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
        const rowMask = Math.ceil(size / 32) * 4;
        const pixels = Buffer.alloc(size * size * 4);
        const mask = Buffer.alloc(rowMask * size);
        for (let y = 0; y < size; y++) {
            const srcRow = (size - 1 - y) * size * 4;
            for (let x = 0; x < size; x++) {
                const s = srcRow + x * 4;
                const d = (y * size + x) * 4;
                pixels[d] = data[s + 2];
                pixels[d + 1] = data[s + 1];
                pixels[d + 2] = data[s];
                pixels[d + 3] = data[s + 3];
                if (data[s + 3] === 0) mask[y * rowMask + (x >> 3)] |= 0x80 >> (x & 7);
            }
        }
        const header = Buffer.alloc(40);
        header.writeUInt32LE(40, 0);
        header.writeInt32LE(size, 4);
        header.writeInt32LE(size * 2, 8);
        header.writeUInt16LE(1, 12);
        header.writeUInt16LE(32, 14);
        header.writeUInt32LE(pixels.length + mask.length, 20);
        frames.push(Buffer.concat([header, pixels, mask]));
    }
    const directory = Buffer.alloc(6 + 16 * sizes.length);
    directory.writeUInt16LE(1, 2);
    directory.writeUInt16LE(sizes.length, 4);
    let offset = directory.length;
    sizes.forEach((size, i) => {
        const entry = 6 + i * 16;
        directory.writeUInt8(size % 256, entry);
        directory.writeUInt8(size % 256, entry + 1);
        directory.writeUInt16LE(1, entry + 4);
        directory.writeUInt16LE(32, entry + 6);
        directory.writeUInt32LE(frames[i].length, entry + 8);
        directory.writeUInt32LE(offset, entry + 12);
        offset += frames[i].length;
    });
    return Buffer.concat([directory, ...frames]);
}

async function encode(buffer: Buffer, format: OutputFormat, quality: number): Promise<Buffer> {
    const image = sharp(buffer);
    switch (format) {
        case 'jpg':
            return image.flatten({ background: '#ffffff' }).jpeg({ quality, mozjpeg: true }).toBuffer();
        case 'webp':
            return image.webp({ quality }).toBuffer();
        case 'avif':
            return image.avif({ quality: Math.min(quality, 80) }).toBuffer();
        case 'gif':
            return image.gif().toBuffer();
        case 'tiff':
            return image.tiff().toBuffer();
        case 'ico':
            return buildIco(buffer);
        default:
            return image.png({ compressionLevel: 9 }).toBuffer();
    }
}

function formatFrom(value: unknown): OutputFormat | null {
    const raw = text(value).toLowerCase().replace('.', '');
    if (raw === 'jpeg' || raw === 'jpg') return 'jpg';
    if (['png', 'webp', 'avif', 'gif', 'tiff', 'ico'].includes(raw)) return raw as OutputFormat;
    if (raw === 'tif') return 'tiff';
    if (raw === 'icono') return 'ico';
    return null;
}

async function sourceFormat(buffer: Buffer): Promise<OutputFormat> {
    const meta = await sharp(buffer).metadata();
    return formatFrom(meta.format) ?? 'png';
}

function outputPath(folder: string, name: string, format: OutputFormat): string {
    fs.mkdirSync(folder, { recursive: true });
    const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
    const base = (name.replace(/\.[a-z0-9]{2,4}$/i, '').replace(/[^\p{L}\p{N} _-]/gu, '').trim().slice(0, 60)) || `imagen_${stamp}`;
    let candidate = path.join(folder, `${base}.${format}`);
    for (let i = 2; fs.existsSync(candidate); i++) candidate = path.join(folder, `${base} (${i}).${format}`);
    return candidate;
}

/**
 * Aplica los pasos en orden sobre una copia y guarda el resultado en la
 * carpeta indicada. Devuelve dónde quedó y qué se hizo en cada paso.
 */
export async function editImage(source: Buffer, steps: EditStep[], locate: Locator, folder: string, name = ''): Promise<EditResult> {
    if (steps.length === 0) throw new Error('No dijiste qué hacerle a la imagen.');
    if (steps.length > MAX_STEPS) throw new Error(`Son demasiados pasos; el máximo es ${MAX_STEPS} por vez.`);

    let buffer: Buffer = await sharp(source, { limitInputPixels: MAX_PIXELS }).rotate().png().toBuffer();
    let format = await sourceFormat(source);
    let quality = 90;
    let maxKb = 0;
    const done: string[] = [];
    let pieces: Box[] = [];

    for (const step of steps) {
        const action = text(step.accion).toLowerCase();
        switch (action) {
            case 'recortar': {
                const [box] = await resolveZones(step, buffer, locate, 0.04);
                if (!box) throw new Error('La zona para recortar quedó fuera de la imagen.');
                buffer = await sharp(buffer).extract(box).png().toBuffer();
                done.push(`Recortada a ${box.width}×${box.height}`);
                break;
            }
            case 'recortar_bordes': {
                buffer = await sharp(buffer).trim({ threshold: num(step.tolerancia, 10, 1, 100) }).png().toBuffer();
                done.push('Bordes vacíos recortados');
                break;
            }
            case 'recorte_circular': {
                const { width, height } = await sizeOf(buffer);
                const side = Math.min(width, height);
                const squared = await sharp(buffer).resize(side, side, { fit: 'cover' }).png().toBuffer();
                const mask = Buffer.from(`<svg width="${side}" height="${side}"><circle cx="${side / 2}" cy="${side / 2}" r="${side / 2}" fill="#fff"/></svg>`);
                buffer = await sharp(squared).composite([{ input: mask, blend: 'dest-in' }]).png().toBuffer();
                if (format === 'jpg') format = 'png';
                done.push('Recortada en círculo');
                break;
            }
            case 'redimensionar': {
                const { width, height } = await sizeOf(buffer);
                const percent = num(step.porcentaje, 0, 1, 400);
                const targetW = percent ? Math.round((width * percent) / 100) : Math.round(num(step.ancho, 0, 0, 10000));
                const targetH = percent ? Math.round((height * percent) / 100) : Math.round(num(step.alto, 0, 0, 10000));
                if (!targetW && !targetH) throw new Error('Para cambiar el tamaño di el ancho, el alto o un porcentaje.');
                const fitName = text(step.ajuste).toLowerCase();
                const fit = targetW && targetH ? (fitName === 'estirar' ? 'fill' : fitName === 'cubrir' ? 'cover' : 'contain') : 'inside';
                buffer = await sharp(buffer)
                    .resize(targetW || null, targetH || null, { fit, background: { r: 0, g: 0, b: 0, alpha: 0 } })
                    .png()
                    .toBuffer();
                const size = await sizeOf(buffer);
                done.push(`Tamaño cambiado a ${size.width}×${size.height}`);
                break;
            }
            case 'rotar': {
                const degrees = num(step.grados, 90, -360, 360);
                buffer = await sharp(buffer).rotate(degrees, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer();
                done.push(`Girada ${degrees}°`);
                break;
            }
            case 'voltear': {
                const vertical = text(step.direccion).toLowerCase().startsWith('v');
                buffer = await (vertical ? sharp(buffer).flip() : sharp(buffer).flop()).png().toBuffer();
                done.push(vertical ? 'Volteada de arriba a abajo' : 'Volteada como espejo');
                break;
            }
            case 'ajustar': {
                const brightness = num(step.brillo, 0, -100, 100);
                const saturation = num(step.saturacion, 0, -100, 100);
                const contrast = num(step.contraste, 0, -100, 100);
                const hue = num(step.tono, 0, -180, 180);
                let image = sharp(buffer).modulate({ brightness: 1 + brightness / 100, saturation: 1 + saturation / 100, hue });
                if (contrast) {
                    const a = 1 + contrast / 100;
                    image = image.linear([a, a, a], [128 * (1 - a), 128 * (1 - a), 128 * (1 - a)]);
                }
                buffer = await image.png().toBuffer();
                done.push('Color ajustado');
                break;
            }
            case 'blanco_y_negro':
                buffer = await sharp(buffer).grayscale().png().toBuffer();
                done.push('En blanco y negro');
                break;
            case 'sepia':
                buffer = await sharp(buffer)
                    .recomb([[0.393, 0.769, 0.189], [0.349, 0.686, 0.168], [0.272, 0.534, 0.131]])
                    .png()
                    .toBuffer();
                done.push('En sepia');
                break;
            case 'invertir':
                buffer = await sharp(buffer).negate({ alpha: false }).png().toBuffer();
                done.push('Colores invertidos');
                break;
            case 'desenfocar':
                buffer = await sharp(buffer).blur(num(step.intensidad, 30, 1, 100) / 4 + 0.3).png().toBuffer();
                done.push('Desenfocada');
                break;
            case 'enfocar':
                buffer = await sharp(buffer).sharpen({ sigma: 1 + num(step.intensidad, 30, 1, 100) / 50 }).png().toBuffer();
                done.push('Más nítida');
                break;
            case 'difuminar_zona':
            case 'pixelar_zona':
            case 'tapar_zona': {
                const boxes = await resolveZones(step, buffer, locate, 0.08);
                const overlays: sharp.OverlayOptions[] = [];
                for (const box of boxes) {
                    const piece = sharp(buffer).extract(box);
                    let input: Buffer;
                    if (action === 'difuminar_zona') {
                        input = await piece.blur(Math.max(4, Math.min(box.width, box.height) / 8)).png().toBuffer();
                    } else if (action === 'pixelar_zona') {
                        const block = Math.max(6, Math.round(Math.min(box.width, box.height) / 10));
                        const small = await piece.resize(Math.max(1, Math.round(box.width / block)), Math.max(1, Math.round(box.height / block))).png().toBuffer();
                        input = await sharp(small).resize(box.width, box.height, { kernel: 'nearest' }).png().toBuffer();
                    } else {
                        const color = parseColor(step.color, '#000000');
                        input = await sharp({ create: { width: box.width, height: box.height, channels: 4, background: { ...color, alpha: 1 } } }).png().toBuffer();
                    }
                    overlays.push({ input, left: box.left, top: box.top });
                }
                buffer = await sharp(buffer).composite(overlays).png().toBuffer();
                const what = action === 'difuminar_zona' ? 'difuminada' : action === 'pixelar_zona' ? 'pixelada' : 'tapada';
                done.push(`${boxes.length} zona${boxes.length > 1 ? 's' : ''} ${what}${boxes.length > 1 ? 's' : ''}`);
                break;
            }
            case 'borrar_zona': {
                const boxes = await resolveZones(step, buffer, locate, 0.12);
                const { data, width, height } = await decode(buffer);
                for (const box of boxes) {
                    if (box.width * box.height > MAX_ERASE_PIXELS) {
                        throw new Error('La zona a borrar es demasiado grande; se puede con objetos pequeños o medianos.');
                    }
                    fillFromSurroundings(data, width, height, box);
                }
                const filled = await encodeRaw(data, width, height);
                const smooth: sharp.OverlayOptions[] = [];
                for (const box of boxes) {
                    const piece = await sharp(filled).extract(box).blur(1.2).png().toBuffer();
                    smooth.push({ input: piece, left: box.left, top: box.top });
                }
                buffer = await sharp(filled).composite(smooth).png().toBuffer();
                done.push(`${boxes.length} zona${boxes.length > 1 ? 's' : ''} borrada${boxes.length > 1 ? 's' : ''} rellenando con lo de alrededor`);
                break;
            }
            case 'quitar_fondo': {
                const { data, width, height } = await decode(buffer);
                const percent = removePlainBackground(data, width, height, num(step.tolerancia, 12, 1, 60));
                buffer = await encodeRaw(data, width, height);
                if (format === 'jpg' || format === 'gif') format = 'png';
                done.push(`Fondo quitado (${percent}% de la imagen quedó transparente)`);
                break;
            }
            case 'texto': {
                const content = text(step.texto).slice(0, 200);
                if (!content) throw new Error('Falta el texto a escribir.');
                const { width, height } = await sizeOf(buffer);
                const size = Math.round((num(step.tamano, 6, 1, 40) / 100) * width);
                const margin = Math.round(size * 0.8);
                const pos = textPosition(text(step.posicion).toLowerCase(), width, height, margin);
                const color = parseColor(step.color, '#ffffff');
                const fill = `rgb(${color.r},${color.g},${color.b})`;
                const outline = color.r + color.g + color.b > 380 ? 'rgba(0,0,0,0.65)' : 'rgba(255,255,255,0.65)';
                const opacity = num(step.opacidad, 100, 5, 100) / 100;
                const svg = `<svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">` +
                    `<text x="${pos.x}" y="${pos.y}" text-anchor="${pos.anchor}" dominant-baseline="${pos.baseline}" ` +
                    `font-family="Segoe UI, Arial, sans-serif" font-weight="700" font-size="${size}" fill="${fill}" ` +
                    `fill-opacity="${opacity}" stroke="${outline}" stroke-width="${Math.max(1, size / 18)}" paint-order="stroke">` +
                    `${escapeXml(content)}</text></svg>`;
                buffer = await sharp(buffer).composite([{ input: Buffer.from(svg) }]).png().toBuffer();
                done.push(`Texto agregado: "${content}"`);
                break;
            }
            case 'agregar_borde': {
                const { width } = await sizeOf(buffer);
                const thickness = Math.round((num(step.grosor, 3, 0.5, 30) / 100) * width);
                const color = parseColor(step.color, '#ffffff');
                buffer = await sharp(buffer)
                    .extend({ top: thickness, bottom: thickness, left: thickness, right: thickness, background: { ...color, alpha: 1 } })
                    .png()
                    .toBuffer();
                done.push('Borde agregado');
                break;
            }
            case 'convertir': {
                const target = formatFrom(step.formato);
                if (!target) throw new Error('Formato no soportado. Se puede: png, jpg, webp, avif, gif, tiff o ico.');
                format = target;
                done.push(`Convertida a ${target.toUpperCase()}`);
                break;
            }
            case 'comprimir': {
                quality = Math.round(num(step.calidad, 75, 10, 100));
                maxKb = Math.round(num(step.peso_max_kb, 0, 0, 100000));
                if (format === 'png' || format === 'gif' || format === 'tiff') format = 'webp';
                done.push(maxKb ? `Comprimida a menos de ${maxKb} KB` : `Comprimida (calidad ${quality})`);
                break;
            }
            case 'separar': {
                if (step !== steps[steps.length - 1]) throw new Error('"separar" tiene que ser el último paso.');
                const { width, height } = await sizeOf(buffer);
                let boxes: Box[];
                let pad = Math.round(Math.min(width, height) * 0.01);
                const rows = Math.round(num(step.filas, 0, 0, 20));
                const columns = Math.round(num(step.columnas, 0, 0, 20));
                if (rows > 0 || columns > 0) {
                    const r = Math.max(1, rows), c = Math.max(1, columns);
                    pad = 0;
                    boxes = [];
                    for (let row = 0; row < r; row++) {
                        for (let col = 0; col < c; col++) {
                            boxes.push({ left: (col * width) / c, top: (row * height) / r, width: width / c, height: height / r });
                        }
                    }
                } else if (text(step.zona)) {
                    boxes = await resolveZones(step, buffer, locate, 0.03);
                } else {
                    boxes = await findSeparateObjects(buffer);
                    if (boxes.length < 2) {
                        throw new Error('No encontré figuras separadas por el fondo. Dime cuántas filas y columnas tiene, o describe qué separar.');
                    }
                }
                if (boxes.length > MAX_PIECES) throw new Error(`Salen ${boxes.length} partes; el máximo es ${MAX_PIECES}.`);
                pieces = boxes
                    .map((box) => clampBox({ left: box.left - pad, top: box.top - pad, width: box.width + pad * 2, height: box.height + pad * 2 }, width, height))
                    .filter((box): box is Box => box !== null);
                done.push(`Separada en ${pieces.length} imágenes`);
                break;
            }
            default:
                throw new Error(`No sé hacer "${action || 'eso'}" con una imagen.`);
        }
    }

    if (pieces.length > 0) {
        const base = name.trim() || 'parte';
        const saved: SavedImage[] = [];
        for (let i = 0; i < pieces.length; i++) {
            const piece = await sharp(buffer).extract(pieces[i]).png().toBuffer();
            const encoded = await encode(piece, format, quality);
            const piecePath = outputPath(folder, `${base} ${i + 1}`, format);
            fs.writeFileSync(piecePath, encoded);
            saved.push({
                ruta: piecePath,
                nombre: path.basename(piecePath),
                ancho: format === 'ico' ? 256 : pieces[i].width,
                alto: format === 'ico' ? 256 : pieces[i].height,
                peso: formatSize(encoded.length),
            });
        }
        return { ...saved[0], formato: format, pasos: done, archivos: saved };
    }

    let output: Buffer = await encode(buffer, format, quality);
    if (maxKb && format !== 'ico') {
        while (output.length > maxKb * 1024 && quality > 15) {
            quality -= 10;
            output = await encode(buffer, format, quality);
        }
        while (output.length > maxKb * 1024) {
            const { width } = await sizeOf(buffer);
            if (width < 200) break;
            buffer = await sharp(buffer).resize(Math.round(width * 0.8)).png().toBuffer();
            output = await encode(buffer, format, quality);
        }
    }

    const finalPath = outputPath(folder, name, format);
    fs.writeFileSync(finalPath, output);
    const finalSize = format === 'ico' ? { width: 256, height: 256 } : await sizeOf(output);

    const saved: SavedImage = {
        ruta: finalPath,
        nombre: path.basename(finalPath),
        ancho: finalSize.width,
        alto: finalSize.height,
        peso: formatSize(output.length),
    };
    return { ...saved, formato: format, pasos: done, archivos: [saved] };
}