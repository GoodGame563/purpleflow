import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = path.dirname(fileURLToPath(import.meta.url));
const source = path.resolve(directory, '../src/isolated/worker.py');
const destinationDirectory = path.resolve(directory, '../dist/isolated');
const destination = path.join(destinationDirectory, 'worker.py');

await mkdir(destinationDirectory, { recursive: true });
await copyFile(source, destination);
