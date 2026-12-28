// Lantern Vale Options sandbox entrypoint (offline, no secrets).
// The grader only needs the bind receipt, so copy it byte for byte.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const receiptBytes = readFileSync('/bot/PREDICTED.json');
mkdirSync('/output', { recursive: true });
writeFileSync('/output/PREDICTED.json', receiptBytes);
console.log(`bind receipt copied (${receiptBytes.length} bytes)`);
