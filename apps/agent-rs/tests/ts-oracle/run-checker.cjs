// TS reference oracle for tests/ts_differential.rs: runs the real
// packages/checker build (`npm run build:shared`) on cases read from stdin and
// prints the results as JSON. Cases run sequentially, like the Rust side.
'use strict';
const fs = require('node:fs');
const path = require('node:path');

const input = JSON.parse(fs.readFileSync(0, 'utf8'));
if (input.dnsServer) {
    require('node:dns/promises').setServers([input.dnsServer]);
}
const { performCheck } = require(path.resolve(__dirname, '../../../../packages/checker/dist/index.js'));

(async () => {
    const out = [];
    for (const c of input.cases) {
        const started = Date.now();
        const result = await performCheck(c.input);
        out.push({ name: c.name, result, elapsedMs: Date.now() - started });
    }
    process.stdout.write(JSON.stringify(out));
})().catch((err) => {
    console.error(err);
    process.exit(1);
});
