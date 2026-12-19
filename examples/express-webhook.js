/**
 * Minimal Express webhook endpoint. The route reads the RAW body
 * (express.raw): the signature covers the exact bytes Seller 360 sent.
 *
 * Run: SELLER360_SITE_KEY=... SELLER360_WEBHOOK_SECRET=... node examples/express-webhook.js
 * (Express is not a dependency of this library; install it in your app.)
 */

import express from 'express';
import { SignatureError } from 'seller360';

import { site } from './shop.js';

const app = express();

app.post('/seller360/webhook', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    await site.handleWebhook(req.body, req.get('S360-Signature'), process.env.SELLER360_WEBHOOK_SECRET);
    res.sendStatus(200);
  } catch (err) {
    if (err instanceof SignatureError) return res.sendStatus(400);
    console.error(err);
    res.sendStatus(500); // Seller 360 retries; recover() also catches up.
  }
});

app.listen(3000);
