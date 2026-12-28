// Sandbox entrypoint: copy the bind receipt to /output/PREDICTED.json.
// Runs offline with no secrets; the live bot runs outside the sandbox.
import { copyFileSync, mkdirSync } from 'node:fs';

mkdirSync('/output', { recursive: true });
copyFileSync('/bot/PREDICTED.json', '/output/PREDICTED.json');
console.log('PREDICTED.json copied to /output');
