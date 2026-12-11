import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it("survives trailing compressed bytes and still parses legitimate compressed JSON", () => {
  // Isolate the old parser's uncaught decompressor exception from the test runner.
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", String.raw`
    import express from 'express';
    import http from 'node:http';
    import { gzipSync, deflateSync } from 'node:zlib';
    const app = express();
    app.use(express.json());
    app.post('/echo', (req, res) => res.json(req.body));
    app.get('/health', (_req, res) => res.send('ok'));
    app.use((err, _req, res, _next) => res.status(400).send('invalid'));
    const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
    const port = server.address().port;
    const send = (body, encoding) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: body ? 'POST' : 'GET',
        path: body ? '/echo' : '/health', headers: body ? { 'content-type': 'application/json',
          'content-encoding': encoding, 'content-length': body.length } : {} }, res => {
        let text = ''; res.on('data', chunk => text += chunk); res.on('end', () => resolve({ status: res.statusCode, text }));
      }); req.on('error', reject); req.end(body);
    });
    try {
      const json = Buffer.from(JSON.stringify({ fixture: true }));
      const good = await send(gzipSync(json), 'gzip');
      if (good.status !== 200 || good.text !== json.toString()) throw new Error('legitimate control failed');
      await send(Buffer.concat([gzipSync(json), Buffer.from('trailing-invalid-bytes')]), 'gzip');
      await send(Buffer.concat([deflateSync(json), Buffer.from('trailing-invalid-bytes')]), 'deflate');
      await new Promise(resolve => setTimeout(resolve, 100));
      const health = await send();
      if (health.status !== 200 || health.text !== 'ok') throw new Error('parser lost availability');
      console.log('PARSER_CONTROLS_OK');
    } finally { server.closeAllConnections(); server.close(); }
  `], { cwd: process.cwd(), encoding: "utf8", timeout: 5000 });
  expect(result.status, result.stderr || String(result.error)).toBe(0);
  expect(result.stdout).toContain("PARSER_CONTROLS_OK");
});
