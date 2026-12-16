// Proceso aparte (utilityProcess) donde se editan las imágenes. Recibe la
// imagen y los pasos, y solo le pide al proceso principal que ubique zonas
// con Gemini cuando un paso lo necesita.
import { editImage, type EditStep, type NormalizedBox } from './imageTools';

type Incoming =
    | { type: 'edit'; id: number; source: Uint8Array; steps: EditStep[]; folder: string; name: string }
    | { type: 'located'; requestId: number; boxes?: NormalizedBox[]; error?: string };

const waiting = new Map<number, { resolve: (boxes: NormalizedBox[]) => void; reject: (err: Error) => void }>();
let nextRequest = 1;

function locate(jpegBase64: string, description: string): Promise<NormalizedBox[]> {
    const requestId = nextRequest++;
    return new Promise((resolve, reject) => {
        waiting.set(requestId, { resolve, reject });
        process.parentPort.postMessage({ type: 'locate', requestId, image: jpegBase64, description });
    });
}

process.parentPort.on('message', async (event: { data: Incoming }) => {
    const message = event.data;
    if (message.type === 'located') {
        const pending = waiting.get(message.requestId);
        if (!pending) return;
        waiting.delete(message.requestId);
        if (message.error) pending.reject(new Error(message.error));
        else pending.resolve(message.boxes ?? []);
        return;
    }
    if (message.type === 'edit') {
        try {
            const result = await editImage(Buffer.from(message.source), message.steps, locate, message.folder, message.name);
            process.parentPort.postMessage({ type: 'done', id: message.id, result });
        } catch (err) {
            process.parentPort.postMessage({ type: 'error', id: message.id, message: (err as Error).message });
        }
    }
});