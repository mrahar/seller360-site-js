/**
 * Framework-free webhook endpoint with node:http.
 */

import { createServer } from 'node:http';
import { SignatureError } from 'seller360';

import { site } from './shop.js';

createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/seller360/webhook') {
    res.writeHead(404).end();
    return;
  }
  const parts = [];
  req.on('data', (part) => parts.push(part));
  req.on('end', async () => {
    try {
      await site.handleWebhook(Buffer.concat(parts), req.headers['s360-signature'], process.env.SELLER360_WEBHOOK_SECRET);
      res.writeHead(200).end();
    } catch (err) {
      res.writeHead(err instanceof SignatureError ? 400 : 500).end();
    }
  });
}).listen(3000);
